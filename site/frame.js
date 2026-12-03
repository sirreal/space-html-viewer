/*
 * Render frame bootstrap for the Live DOM Viewer.
 *
 * app.js wraps this script in a document and loads it as a data: URL in an
 * iframe with sandbox="allow-scripts ..." (no allow-same-origin). A data:
 * document always has an opaque origin and comes with no HTTP response, so no
 * framing header or access gate can block it. It cannot read the site's
 * cookies or storage, and the parent never touches its DOM.
 *
 * This file is never served as a document, only fetched as text.
 *
 * Protocol (all through postMessage):
 *   frame → parent  {type:"ready"}
 *   parent → frame  {type:"render", id, html, selector, scripting}
 *   frame → parent  {type:"tree", id, tree, info, mutated, truncated}
 *   frame → parent  {type:"log", id, level, text}
 *   parent → frame  {type:"options", id, selector}
 *
 * The tree carries values exactly as the DOM reports them: nodeName,
 * nodeValue, namespaceURI, prefix, localName, attribute name and value.
 * Nothing is computed or renamed here.
 *
 * The markup is written with document.open()/write()/close(), the same way
 * Hixie's viewer and html-api-debugger do it. document.open() keeps the
 * Window, so w() survives, but it erases every event listener, so the
 * listeners are installed again after each open() call.
 *
 * With scripting off, the markup goes into a nested
 * <iframe sandbox="allow-same-origin"> instead. Without allow-scripts,
 * scripting is disabled for that document, so its parser runs with the
 * scripting flag off. This script writes and reads it from outside, which
 * needs the two documents to share an origin, so the parent adds
 * allow-same-origin to this frame's sandbox too. This frame's origin is
 * still opaque: a data: document gets a new opaque origin whatever its
 * sandbox says.
 */
( () => {
	'use strict';

	const parentWin = window.parent;
	if ( parentWin === window ) {
		return;
	}

	// Capture built-ins before test scripts get a chance to replace them.
	const call = Function.prototype.call.bind( Function.prototype.call );
	const getter = ( proto, name ) => {
		const d = Object.getOwnPropertyDescriptor( proto, name );
		return ( obj ) => call( d.get, obj );
	};
	const method = ( proto, name ) => {
		const f = proto[ name ];
		return ( obj, ...args ) => call( f, obj, ...args );
	};

	const nodeType = getter( Node.prototype, 'nodeType' );
	const nodeName = getter( Node.prototype, 'nodeName' );
	const nodeValue = getter( Node.prototype, 'nodeValue' );
	const childNodes = getter( Node.prototype, 'childNodes' );
	const nodeListLength = getter( NodeList.prototype, 'length' );
	const nodeListItem = method( NodeList.prototype, 'item' );
	const hasChildNodes = method( Node.prototype, 'hasChildNodes' );
	const elNamespace = getter( Element.prototype, 'namespaceURI' );
	const elLocalName = getter( Element.prototype, 'localName' );
	const elPrefix = getter( Element.prototype, 'prefix' );
	const elAttributes = getter( Element.prototype, 'attributes' );
	const elMatches = method( Element.prototype, 'matches' );
	const elShadowRoot = getter( Element.prototype, 'shadowRoot' );
	const mapLength = getter( NamedNodeMap.prototype, 'length' );
	const mapItem = method( NamedNodeMap.prototype, 'item' );
	const attrName = getter( Attr.prototype, 'name' );
	const attrValue = getter( Attr.prototype, 'value' );
	const attrNamespace = getter( Attr.prototype, 'namespaceURI' );
	const attrLocalName = getter( Attr.prototype, 'localName' );
	const attrPrefix = getter( Attr.prototype, 'prefix' );
	const templateContent = getter( HTMLTemplateElement.prototype, 'content' );
	const shadowMode = getter( ShadowRoot.prototype, 'mode' );
	const doctypeName = getter( DocumentType.prototype, 'name' );
	const doctypePublicId = getter( DocumentType.prototype, 'publicId' );
	const doctypeSystemId = getter( DocumentType.prototype, 'systemId' );
	const docDoctype = getter( Document.prototype, 'doctype' );
	const docCompatMode = getter( Document.prototype, 'compatMode' );
	const docTitle = getter( Document.prototype, 'title' );
	const docReadyState = getter( Document.prototype, 'readyState' );
	const docCreateElement = method( Document.prototype, 'createElement' );
	const elSetAttribute = method( Element.prototype, 'setAttribute' );
	const nodeReplaceChildren = method( Element.prototype, 'replaceChildren' );
	const frameContentDocument = getter( HTMLIFrameElement.prototype, 'contentDocument' );
	const docOpen = method( Document.prototype, 'open' );
	const docWrite = method( Document.prototype, 'write' );
	const docClose = method( Document.prototype, 'close' );
	const addListener = method( EventTarget.prototype, 'addEventListener' );
	const parentPostMessage = parentWin.postMessage.bind( parentWin );
	const postMessage = ( msg ) => parentPostMessage( msg, '*' );
	const setTimeout_ = window.setTimeout.bind( window );
	const MO = window.MutationObserver;
	const moObserve = method( MO.prototype, 'observe' );
	const moTakeRecords = method( MO.prototype, 'takeRecords' );
	const ObjectToString = Object.prototype.toString;

	const HTML_NS = 'http://www.w3.org/1999/xhtml';
	const MAX_NODES = 20000;
	const MAX_LOG_TEXT = 10000;

	let runId = null;
	let selector = '';
	// The document the markup was written into: this one, or the nested
	// scripting-off frame's.
	let target = document;
	let mutated = false;
	let sendScheduled = false;

	const observerOptions = {
		subtree: true,
		childList: true,
		attributes: true,
		characterData: true,
	};
	// Any mutation after the first snapshot. The browser doesn't say whether
	// the parser or a script made it, so neither does this.
	const observer = new MO( () => {
		mutated = true;
		scheduleSend();
	} );

	function serialize( root ) {
		let count = 0;
		let truncated = false;

		const children = ( node ) => {
			const list = childNodes( node );
			const len = nodeListLength( list );
			const out = [];
			for ( let i = 0; i < len; i++ ) {
				if ( count >= MAX_NODES ) {
					truncated = true;
					break;
				}
				out.push( one( nodeListItem( list, i ) ) );
			}
			return out;
		};

		const one = ( node ) => {
			count++;
			const t = nodeType( node );
			const o = { t, n: nodeName( node ) };
			switch ( t ) {
				case 1: {
					o.ns = elNamespace( node );
					o.ln = elLocalName( node );
					o.pfx = elPrefix( node );
					const map = elAttributes( node );
					const len = mapLength( map );
					if ( len ) {
						o.a = [];
						for ( let i = 0; i < len; i++ ) {
							const attr = mapItem( map, i );
							o.a.push( [
								attrName( attr ),
								attrValue( attr ),
								attrNamespace( attr ),
								attrLocalName( attr ),
								attrPrefix( attr ),
							] );
						}
					}
					if ( selector ) {
						try {
							if ( elMatches( node, selector ) ) {
								o.m = 1;
							}
						} catch {}
					}
					if ( o.ns === HTML_NS && o.ln === 'template' ) {
						const content = templateContent( node );
						moObserve( observer, content, observerOptions );
						o.tc = children( content );
					}
					const sr = elShadowRoot( node );
					if ( sr ) {
						moObserve( observer, sr, observerOptions );
						o.sr = { mode: shadowMode( sr ), c: children( sr ) };
					}
					break;
				}
				case 10:
					o.n = doctypeName( node );
					o.pub = doctypePublicId( node );
					o.sys = doctypeSystemId( node );
					break;
				default:
					o.v = nodeValue( node );
			}
			if ( t !== 10 && hasChildNodes( node ) ) {
				o.c = children( node );
			}
			return o;
		};

		return { tree: { t: nodeType( root ), n: nodeName( root ), c: children( root ) }, truncated };
	}

	function documentInfo() {
		const dt = docDoctype( target );
		return {
			compatMode: docCompatMode( target ),
			title: docTitle( target ),
			doctype: dt
				? { name: doctypeName( dt ), publicId: doctypePublicId( dt ), systemId: doctypeSystemId( dt ) }
				: null,
			readyState: docReadyState( target ),
		};
	}

	function send() {
		sendScheduled = false;
		moTakeRecords( observer );
		const { tree, truncated } = serialize( target );
		postMessage( { type: 'tree', id: runId, tree, info: documentInfo(), mutated, truncated } );
	}

	function scheduleSend() {
		if ( ! sendScheduled ) {
			sendScheduled = true;
			setTimeout_( send, 30 );
		}
	}

	// Values are logged as the browser converts them: String( value ).
	function format( v ) {
		try {
			return String( v );
		} catch {
			// String() throws for an object whose conversion throws.
			return call( ObjectToString, v );
		}
	}

	function log( level, args ) {
		let text = Array.prototype.map.call( args, format ).join( ' ' );
		if ( text.length > MAX_LOG_TEXT ) {
			text = text.slice( 0, MAX_LOG_TEXT ) + '…';
		}
		postMessage( { type: 'log', id: runId, level, text } );
	}

	function w( s ) {
		log( 'w', arguments.length ? [ s ] : [ '' ] );
	}

	for ( const level of [ 'log', 'info', 'warn', 'error', 'debug' ] ) {
		const original = console[ level ];
		console[ level ] = function ( ...args ) {
			log( level, args );
			return call( original, console, ...args );
		};
	}

	function onMessage( e ) {
		if ( e.source !== parentWin || ! e.data || typeof e.data !== 'object' ) {
			return;
		}
		if ( e.data.type === 'render' && runId === null ) {
			render( e.data );
		} else if ( e.data.type === 'options' && e.data.id === runId ) {
			selector = typeof e.data.selector === 'string' ? e.data.selector : '';
			send();
		}
	}

	function installListeners() {
		window.w = w;
		addListener( window, 'message', onMessage );
		addListener( window, 'error', ( e ) => {
			const where = e.filename ? ` (${ e.filename.replace( /^.*\//, '' ) }:${ e.lineno }:${ e.colno })` : '';
			log( 'error', [ `Uncaught ${ e.error !== undefined ? format( e.error ) : e.message }${ where }` ] );
		} );
		addListener( window, 'unhandledrejection', ( e ) => {
			log( 'error', [ `Unhandled rejection: ${ format( e.reason ) }` ] );
		} );
		addListener( document, 'DOMContentLoaded', scheduleSend );
		addListener( window, 'load', scheduleSend );
	}

	function render( msg ) {
		runId = msg.id;
		selector = typeof msg.selector === 'string' ? msg.selector : '';
		const html = String( msg.html );

		if ( msg.scripting === false ) {
			renderScriptingOff( html );
			return;
		}

		docOpen( document );
		installListeners();
		try {
			docWrite( document, html );
			docClose( document );
		} catch ( e ) {
			log( 'error', [ `Viewer error: ${ format( e ) }` ] );
		}

		moObserve( observer, document, observerOptions );
		send();
	}

	function renderScriptingOff( html ) {
		addListener( window, 'error', ( e ) => {
			log( 'error', [ `Viewer error: ${ e.error !== undefined ? format( e.error ) : e.message }` ] );
		} );

		// Make the nested frame fill this one.
		const style = docCreateElement( document, 'style' );
		style.textContent =
			'html,body{margin:0;height:100%}iframe{display:block;width:100%;height:100%;border:0}';
		const frame = docCreateElement( document, 'iframe' );
		elSetAttribute( frame, 'sandbox', 'allow-same-origin' );
		elSetAttribute( frame, 'title', 'Rendered view, scripting off' );
		nodeReplaceChildren( document.body, style, frame );

		target = frameContentDocument( frame );
		if ( ! target ) {
			target = document;
			log( 'error', [ 'Viewer error: the scripting-off frame is not readable.' ] );
			send();
			return;
		}
		try {
			docOpen( target );
			docWrite( target, html );
			docClose( target );
		} catch ( e ) {
			log( 'error', [ `Viewer error: ${ format( e ) }` ] );
		}

		moObserve( observer, target, observerOptions );
		addListener( target, 'DOMContentLoaded', scheduleSend );
		addListener( frame, 'load', scheduleSend );
		send();
	}

	addListener( window, 'message', onMessage );
	postMessage( { type: 'ready' } );
} )();
