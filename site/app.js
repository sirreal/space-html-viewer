// Live DOM Viewer: parent page.
//
// The test markup runs in a data: URL document built from frame.js, loaded
// in a sandboxed iframe. A data: document has an opaque origin, so the frame
// can't reach this page, its cookies or its storage. No HTTP response is
// involved, so platform framing headers and the private Space access gate
// can't block it. This page never reads the frame's DOM. The frame serializes
// its own tree and posts it here, and everything it sends is rendered with
// textContent, never as markup.
//
// With scripting off, the frame writes the markup into a nested frame that
// has no allow-scripts. Reading that nested document needs allow-same-origin
// on the outer frame as well; its origin stays opaque because it is a data:
// document.

const FRAME_SCRIPT_URL = new URL( 'frame.js', import.meta.url );
const FRAME_SANDBOX = 'allow-scripts allow-forms allow-modals';
const FRAME_SANDBOX_SCRIPTING_OFF = `${ FRAME_SANDBOX } allow-same-origin`;
const DEBOUNCE_MS = 150;
const FRAME_TIMEOUT_MS = 8000;
const MAX_LOG_ENTRIES = 2000;
const DEFAULT_MARKUP = '<!DOCTYPE html>';
const STORAGE_PREFIX = 'live-dom-viewer-';
// Reads the whole query string as markup with decodeURIComponent.
const HIXIE_VIEWER = 'https://software.hixie.ch/utilities/js/live-dom-viewer/';

const $ = ( id ) => /** @type {any} */ ( document.getElementById( id ) );
const el = {
	input: $( 'input-html' ),
	autorun: $( 'autorun' ),
	scripting: $( 'scripting' ),
	logHint: $( 'log-hint' ),
	run: $( 'run' ),
	copyLink: $( 'copy-link' ),
	copyLinkWarning: $( 'copy-link-warning' ),
	openHixie: $( 'open-hixie' ),
	openHixieWarning: $( 'open-hixie-warning' ),
	copyTree: $( 'copy-tree' ),
	copyWpt: $( 'copy-wpt' ),
	showInvisible: $( 'show-invisible' ),
	selector: $( 'selector' ),
	selectorError: $( 'selector-error' ),
	treeStatus: $( 'tree-status' ),
	tree: $( 'dom-tree' ),
	frameHolder: $( 'frame-holder' ),
	log: $( 'log' ),
	clearLog: $( 'clear-log' ),
	docInfo: $( 'doc-info' ),
};

const state = {
	html: '',
	selector: '',
	showInvisible: false,
	scripting: true,
};

/** @type {{frame: HTMLIFrameElement, id: number, ready: boolean, timer: number}|null} */
let current = null;
let runCounter = 0;
/** @type {any} */
let lastTree = null;
let debounceTimer = 0;
/** @type {Promise<string>|null} */
let frameUrlPromise = null;

function getFrameUrl() {
	frameUrlPromise ??= fetch( FRAME_SCRIPT_URL, { credentials: 'same-origin' } )
		.then( ( r ) => {
			if ( ! r.ok ) {
				throw new Error( `HTTP ${ r.status } loading frame.js` );
			}
			return r.text();
		} )
		.then( ( code ) => {
			const doc = `<!DOCTYPE html><meta charset="utf-8"><title>render frame</title><script>${ code.replace( /<\/(script)/gi, '<\\/$1' ) }</script>`;
			return `data:text/html;charset=utf-8,${ encodeURIComponent( doc ) }`;
		} );
	frameUrlPromise.catch( () => {
		frameUrlPromise = null;
	} );
	return frameUrlPromise;
}

// ---------------------------------------------------------------- storage

function storageGet( key ) {
	try {
		return localStorage.getItem( STORAGE_PREFIX + key );
	} catch {
		return null;
	}
}

function storageSet( key, value ) {
	try {
		if ( value === null ) {
			localStorage.removeItem( STORAGE_PREFIX + key );
		} else {
			localStorage.setItem( STORAGE_PREFIX + key, value );
		}
	} catch {}
}

// ---------------------------------------------------------------- URL state

// All state lives in the fragment, which the browser never sends to the
// server: #selector=…&invisible&scripting=off&html=…
// Browsers still cap total URL length. Firefox rejects URLs over 1 MiB
// (network.standard-url.max-length); Chrome over 2 MiB.
const URL_LIMIT = 1024 * 1024;
// Hixie's viewer takes the markup as its query string, which is sent to his
// server. 8 KiB is a common server request-line limit (Apache, nginx).
const HIXIE_URL_LIMIT = 8 * 1024;

function readURL() {
	const params = new URLSearchParams( location.hash.slice( 1 ) );
	state.html = params.get( 'html' ) ?? DEFAULT_MARKUP;
	state.selector = params.get( 'selector' ) ?? '';
	if ( params.has( 'invisible' ) ) {
		state.showInvisible = true;
	}
	state.scripting = params.get( 'scripting' ) !== 'off';
}

function writeURL() {
	// encodeURIComponent throws on lone surrogates. Replace them with U+FFFD,
	// as URLSearchParams would.
	const html = encodeURIComponent( state.html.toWellFormed() );
	const parts = [];
	if ( state.selector ) {
		parts.push( `selector=${ encodeURIComponent( state.selector.toWellFormed() ) }` );
	}
	if ( state.showInvisible ) {
		parts.push( 'invisible' );
	}
	if ( ! state.scripting ) {
		parts.push( 'scripting=off' );
	}
	parts.push( `html=${ html }` );
	const u = new URL( location.href );
	u.search = '';
	u.hash = parts.join( '&' );
	history.replaceState( null, '', u );
	el.openHixie.href = HIXIE_VIEWER + ( html ? `?${ html }` : '' );

	// Messages change only when a limit is crossed, so the live region
	// doesn't announce every keystroke.
	warnLength( el.copyLink, el.copyLinkWarning, u.href.length > URL_LIMIT, 'Link is over 1 MiB. Firefox rejects URLs that long; Chrome allows up to 2 MiB.' );
	warnLength( el.openHixie, el.openHixieWarning, el.openHixie.href.length > HIXIE_URL_LIMIT, 'Hixie link is over 8 KiB, a common server limit. His server may reject it.' );
}

function warnLength( control, warning, over, message ) {
	control.classList.toggle( 'over-limit', over );
	const text = over ? message : '';
	if ( warning.textContent !== text ) {
		warning.textContent = text;
	}
}

// ---------------------------------------------------------------- rendering

async function render() {
	clearTimeout( debounceTimer );
	if ( current ) {
		clearTimeout( current.timer );
	}
	runCounter += 1;
	const id = runCounter;

	let frameUrl;
	try {
		frameUrl = await getFrameUrl();
	} catch ( e ) {
		if ( id === runCounter ) {
			setStatus( `Couldn't load the rendering frame: ${ e instanceof Error ? e.message : e }`, true );
		}
		return;
	}
	if ( id !== runCounter ) {
		return;
	}

	const frame = document.createElement( 'iframe' );
	// The sandbox attribute must be set before the frame navigates.
	frame.setAttribute( 'sandbox', state.scripting ? FRAME_SANDBOX : FRAME_SANDBOX_SCRIPTING_OFF );
	frame.title = 'Rendered view';
	frame.src = frameUrl;

	const run = { frame, id, ready: false, timer: 0 };
	run.timer = window.setTimeout( () => {
		if ( current === run && ! run.ready ) {
			setStatus( 'The rendering frame did not load. Reload the page to try again.', true );
		}
	}, FRAME_TIMEOUT_MS );
	current = run;

	el.log.replaceChildren();
	el.frameHolder.replaceChildren( frame );
}

function scheduleRender() {
	clearTimeout( debounceTimer );
	debounceTimer = window.setTimeout( render, DEBOUNCE_MS );
}

window.addEventListener( 'message', ( e ) => {
	const run = current;
	if ( ! run || e.source !== run.frame.contentWindow ) {
		return;
	}
	const data = e.data;
	if ( ! data || typeof data !== 'object' ) {
		return;
	}
	if ( data.type === 'ready' ) {
		if ( run.ready ) {
			return;
		}
		run.ready = true;
		clearTimeout( run.timer );
		run.frame.contentWindow?.postMessage(
			{
				type: 'render',
				id: run.id,
				html: state.html,
				selector: state.selector,
				scripting: state.scripting,
			},
			'*',
		);
		return;
	}
	if ( data.id !== run.id ) {
		return;
	}
	if ( data.type === 'tree' && data.tree && typeof data.tree === 'object' ) {
		lastTree = data;
		drawTree();
		drawInfo();
	} else if ( data.type === 'log' ) {
		appendLog( String( data.level ), String( data.text ) );
	}
} );

// ---------------------------------------------------------------- text helpers

function replaceInvisible( s ) {
	// Unicode classifies U+2800 BRAILLE PATTERN BLANK as a symbol.
	return String( s ).replace( /[\p{Cc}\p{White_Space}\p{Default_Ignorable_Code_Point}\u2800]/gu, ( c ) => {
		const cp = /** @type {number} */ ( c.codePointAt( 0 ) );
		switch ( cp ) {
			case 0x7f:
				return '\u{2421}';
			case 0x0a:
				return '\u{240A}\n';
			case 0x09:
				return '\u{2409}\t';
		}
		if ( cp <= 0x20 ) {
			return String.fromCodePoint( cp + 0x2400 );
		}
		return `⟦U+${ cp.toString( 16 ).toUpperCase().padStart( 4, '0' ) }⟧`;
	} );
}

const show = ( s ) => ( state.showInvisible ? replaceInvisible( s ) : String( s ) );

const NS = {
	html: 'http://www.w3.org/1999/xhtml',
	svg: 'http://www.w3.org/2000/svg',
	math: 'http://www.w3.org/1998/Math/MathML',
};

/**
 * Element label: nodeName as the DOM reports it. Following html-api-debugger,
 * SVG and MathML elements get an "svg:" or "math:" marker; any other
 * namespace is shown in full. The namespaceURI is in the hover title.
 */
function elementLabel( n ) {
	if ( n.ns === NS.html ) {
		return String( n.n );
	}
	if ( n.ns === NS.svg ) {
		return `svg:${ n.n }`;
	}
	if ( n.ns === NS.math ) {
		return `math:${ n.n }`;
	}
	return `{${ n.ns ?? 'null' }}${ n.n }`;
}

function nodeLabel( n ) {
	switch ( n.t ) {
		case 1:
			return show( elementLabel( n ) );
		case 10:
			return `DOCTYPE: ${ show( n.n ) }`;
		case 7:
			return `#processing-instruction(${ show( n.n ) })`;
		default:
			return show( n.n );
	}
}

/** Attribute as the DOM reports it: [name, value, namespaceURI, localName, prefix]. */
function attrParts( a ) {
	const [ name, value, ns, local, prefix ] = a;
	return {
		name: String( name ),
		value: String( value ),
		ns: ns ?? null,
		local: String( local ),
		prefix: prefix ?? null,
	};
}

// ---------------------------------------------------------------- tree view

function makeCode( text, className ) {
	const c = document.createElement( 'code' );
	if ( className ) {
		c.className = className;
	}
	c.textContent = text;
	return c;
}

function drawTree() {
	el.tree.replaceChildren();
	if ( ! lastTree ) {
		return;
	}
	buildList( lastTree.tree.c ?? [], el.tree, [] );

	const notes = [];
	if ( ! state.scripting ) {
		notes.push( 'Parsed with scripting disabled.' );
	}
	if ( lastTree.mutated ) {
		notes.push( 'The DOM changed after the first snapshot. The view shows the current DOM.' );
	}
	if ( lastTree.truncated ) {
		notes.push( 'The tree is too large; only the first 20,000 nodes are shown.' );
	}
	setStatus( notes.join( ' ' ), false, Boolean( lastTree.mutated ) );
}

function setStatus( text, isError = false, isMutated = false ) {
	el.treeStatus.textContent = text;
	el.treeStatus.classList.toggle( 'error', isError );
	el.treeStatus.classList.toggle( 'mutated', isMutated );
}

function buildList( children, ul, crumbs ) {
	for ( const n of children ) {
		const li = document.createElement( 'li' );
		li.className = `t${ n.t }`;
		const label = nodeLabel( n );
		const path = [ ...crumbs, label ];
		li.title = `(${ path.length }) ${ path.join( ' > ' ) }`;

		if ( n.t === 10 ) {
			li.append( 'DOCTYPE: ', makeCode( show( n.n ) ) );
			for ( const [ key, val ] of [
				[ 'publicId', n.pub ],
				[ 'systemId', n.sys ],
			] ) {
				if ( val ) {
					li.append( ' ', attributeSpan( key, String( val ), null ) );
				}
			}
		} else if ( n.t === 1 ) {
			const element = n.m ? document.createElement( 'mark' ) : li;
			const code = makeCode( label, 'element' );
			code.title = `namespaceURI: ${ show( n.ns ?? 'null' ) }`;
			element.append( code );
			for ( const a of n.a ?? [] ) {
				const p = attrParts( a );
				element.append( ' ', attributeSpan( p.name, p.value, p.ns ) );
			}
			if ( n.m ) {
				li.append( element );
			}
		} else {
			const hasValue = typeof n.v === 'string' && n.v !== '';
			li.append( makeCode( label, hasValue ? 'hasNodeValue' : '' ) );
			if ( hasValue ) {
				const pre = document.createElement( 'pre' );
				pre.className = 'nodeValue';
				pre.textContent = show( n.v );
				li.append( pre );
			}
		}

		if ( n.sr ) {
			const sub = document.createElement( 'ul' );
			sub.className = 'shadow-root';
			sub.dataset.label = `#shadow-root (${ String( n.sr.mode ) })`;
			buildList( n.sr.c ?? [], sub, [ ...path, `#shadow-root` ] );
			li.append( sub );
		}
		if ( n.tc ) {
			const sub = document.createElement( 'ul' );
			sub.className = 'template';
			sub.dataset.label = 'content';
			buildList( n.tc, sub, [ ...path, 'content' ] );
			li.append( sub );
		}
		if ( n.c?.length ) {
			const sub = document.createElement( 'ul' );
			buildList( n.c, sub, path );
			li.append( sub );
		}
		ul.append( li );
	}
}

/**
 * The attribute's qualified name as the DOM reports it. A namespaced
 * attribute is marked and carries its namespaceURI in the hover title, so
 * xlink:href in the XLink namespace looks different from a plain attribute
 * named "xlink:href".
 */
function attributeSpan( name, value, nsURI ) {
	const span = document.createElement( 'span' );
	span.className = 't2';
	const nameCode = makeCode( show( name ), nsURI ? 'attribute name namespaced' : 'attribute name' );
	if ( nsURI ) {
		nameCode.title = `namespaceURI: ${ show( nsURI ) }`;
	}
	span.append( nameCode, '="', makeCode( show( value ), 'attribute value' ), '"' );
	return span;
}

// ---------------------------------------------------------------- text output

/** Box-drawing tree, the same format as html-api-debugger's "Copy tree". */
function treeAsText( root ) {
	let text = '';
	const go = ( children, prepend ) => {
		children.forEach( ( n, i ) => {
			const isLast = i === children.length - 1;
			let line = `${ isLast ? '└' : '├' }─${ nodeLabel( n ) }`;
			if ( n.t === 10 ) {
				if ( n.pub ) {
					line += ` publicId="${ show( n.pub ) }"`;
				}
				if ( n.sys ) {
					line += ` systemId="${ show( n.sys ) }"`;
				}
			}
			if ( typeof n.v === 'string' && n.v !== '' ) {
				line += ` ${ show( n.v ) }`;
			}
			for ( const a of n.a ?? [] ) {
				// Namespaced attributes in Clark notation: {namespaceURI}localName.
				const p = attrParts( a );
				const attrName = p.ns ? `{${ p.ns }}${ p.local }` : p.name;
				line += ` ${ show( attrName ) }="${ show( p.value ) }"`;
			}
			text += `${ prepend }${ line.replaceAll( '\n', ' ' ) }\n`;
			const next = `${ prepend }${ isLast ? ' ' : '│' } `;
			if ( n.sr ) {
				text += `${ next }#shadow-root (${ n.sr.mode })\n`;
				go( n.sr.c ?? [], `${ next }  ` );
			}
			if ( n.tc ) {
				go( n.tc, next );
			}
			if ( n.c?.length ) {
				go( n.c, next );
			}
		} );
	};
	go( root.c ?? [], '' );
	return text;
}

/**
 * The web-platform-tests tree construction format: the "#document" section of
 * the .dat files in wpt/html/syntax/parsing/resources (formerly
 * html5lib-tests). This follows serializeTree() in resources/test.js there,
 * including root.normalize(): adjacent text nodes are joined, as the test
 * harness does before comparing.
 */
const WPT_NS_PREFIX = {
	'http://www.w3.org/2000/svg': 'svg',
	'http://www.w3.org/1998/Math/MathML': 'math',
	'http://www.w3.org/1999/xlink': 'xlink',
	'http://www.w3.org/XML/1998/namespace': 'xml',
	'http://www.w3.org/2000/xmlns/': 'xmlns',
};

function treeAsWpt( root ) {
	const lines = [ '#document' ];
	const go = ( children, depth ) => {
		const pad = ' '.repeat( 2 * depth - 1 );
		const innerPad = ' '.repeat( 2 * depth + 1 );
		for ( let i = 0; i < children.length; i++ ) {
			const n = children[ i ];
			switch ( n.t ) {
				case 10:
					if ( ! n.n ) {
						lines.push( `|${ pad }<!DOCTYPE >` );
					} else if ( n.pub || n.sys ) {
						lines.push( `|${ pad }<!DOCTYPE ${ n.n } "${ n.pub }" "${ n.sys }">` );
					} else {
						lines.push( `|${ pad }<!DOCTYPE ${ n.n }>` );
					}
					break;
				case 1: {
					const tag =
						n.ns && n.ns !== NS.html
							? `${ WPT_NS_PREFIX[ n.ns ] ?? `{${ n.ns }}` } ${ n.ln }`
							: n.ln;
					lines.push( `|${ pad }<${ tag }>` );
					const attrs = ( n.a ?? [] )
						.map( attrParts )
						.map( ( p ) => [
							p.ns ? `${ WPT_NS_PREFIX[ p.ns ] ?? `{${ p.ns }}` } ${ p.local }` : p.local,
							p.value,
						] )
						.sort( ( x, y ) => ( x[ 0 ] === y[ 0 ] ? 0 : x[ 0 ] > y[ 0 ] ? 1 : -1 ) );
					for ( const [ name, value ] of attrs ) {
						lines.push( `|${ innerPad }${ name }="${ value }"` );
					}
					if ( n.tc ) {
						lines.push( `|${ innerPad }content` );
						go( n.tc, depth + 2 );
					}
					break;
				}
				case 3: {
					// normalize(): join a run of adjacent text nodes; drop empty ones.
					let text = n.v ?? '';
					while ( children[ i + 1 ]?.t === 3 ) {
						i += 1;
						text += children[ i ].v ?? '';
					}
					if ( text !== '' ) {
						lines.push( `|${ pad }"${ text }"` );
					}
					break;
				}
				case 8:
					lines.push( `|${ pad }<!-- ${ n.v } -->` );
					break;
				case 7:
					lines.push( `|${ pad }<?${ n.n } ${ n.v ?? '' }?>` );
					break;
			}
			if ( n.t !== 3 && n.c?.length ) {
				go( n.c, depth + 1 );
			}
		}
	};
	go( root.c ?? [], 1 );
	return `${ lines.join( '\n' ) }\n`;
}

// ---------------------------------------------------------------- document info

function drawInfo() {
	const info = lastTree?.info;
	el.docInfo.replaceChildren();
	if ( ! info ) {
		return;
	}
	const rows = [
		[ 'compatMode', info.compatMode ],
		[ 'Title', info.title ],
		[ 'DOCTYPE name', info.doctype ? info.doctype.name : '(none)' ],
		[ 'publicId', info.doctype?.publicId ],
		[ 'systemId', info.doctype?.systemId ],
		[ 'readyState', info.readyState ],
	];
	for ( const [ term, value ] of rows ) {
		if ( value === undefined || value === null || ( value === '' && term !== 'Title' ) ) {
			continue;
		}
		const dt = document.createElement( 'dt' );
		dt.textContent = term;
		const dd = document.createElement( 'dd' );
		dd.append( makeCode( show( value ) ) );
		el.docInfo.append( dt, dd );
	}
}

// ---------------------------------------------------------------- log

function appendLog( level, text ) {
	if ( el.log.childElementCount >= MAX_LOG_ENTRIES ) {
		el.log.firstElementChild?.remove();
	}
	const li = document.createElement( 'li' );
	li.className = `log-${ level.replace( /[^a-z]/g, '' ) }`;
	if ( level !== 'w' ) {
		const badge = document.createElement( 'span' );
		badge.className = 'level';
		badge.textContent = level;
		li.append( badge, ' ' );
	}
	const pre = document.createElement( 'span' );
	pre.className = 'text';
	pre.dataset.raw = text;
	pre.textContent = show( text );
	li.append( pre );
	el.log.append( li );
	el.log.scrollTop = el.log.scrollHeight;
}

// ---------------------------------------------------------------- selector

function validateSelector( value ) {
	if ( ! value ) {
		return null;
	}
	try {
		document.createDocumentFragment().querySelector( value );
		return null;
	} catch ( e ) {
		if ( e instanceof DOMException && e.name === 'SyntaxError' ) {
			return `Invalid selector: ${ value }`;
		}
		throw e;
	}
}

function applySelector() {
	const value = el.selector.value.trim();
	const error = validateSelector( value );
	el.selectorError.hidden = ! error;
	el.selectorError.textContent = error ?? '';
	el.selector.setAttribute( 'aria-invalid', error ? 'true' : 'false' );
	state.selector = error ? '' : value;
	writeURL();
	if ( current?.ready ) {
		current.frame.contentWindow?.postMessage( { type: 'options', id: current.id, selector: state.selector }, '*' );
	}
}

// ---------------------------------------------------------------- clipboard

async function copy( button, text ) {
	const original = button.textContent;
	try {
		await navigator.clipboard.writeText( text );
		button.textContent = 'Copied';
	} catch {
		button.textContent = 'Copy failed';
	}
	setTimeout( () => {
		button.textContent = original;
	}, 1500 );
}

// ---------------------------------------------------------------- wiring

function loadState() {
	state.showInvisible = storageGet( 'showInvisible' ) === '1';
	readURL();

	el.input.value = state.html;
	el.selector.value = state.selector;
	el.showInvisible.checked = state.showInvisible;
	el.scripting.checked = state.scripting;
	updateLogHint();
	applySelectorError();
	writeURL();
}

function init() {
	// The fragment stores the document and settings.
	for ( const link of document.querySelectorAll( 'a.skip' ) ) {
		link.addEventListener( 'click', ( event ) => {
			event.preventDefault();
			document.querySelector( link.hash ).focus();
		} );
	}

	loadState();
	// replaceState doesn't fire this; it fires for edits to the address bar
	// and for links to this page followed from this page.
	window.addEventListener( 'hashchange', () => {
		loadState();
		render();
	} );

	el.input.addEventListener( 'input', () => {
		state.html = el.input.value;
		writeURL();
		if ( el.autorun.checked ) {
			scheduleRender();
		}
	} );
	el.input.addEventListener( 'keydown', ( e ) => {
		if ( e.key === 'Enter' && ( e.ctrlKey || e.metaKey ) ) {
			e.preventDefault();
			render();
		}
	} );
	el.run.addEventListener( 'click', render );
	el.scripting.addEventListener( 'change', () => {
		state.scripting = el.scripting.checked;
		updateLogHint();
		writeURL();
		render();
	} );
	el.autorun.addEventListener( 'change', () => {
		storageSet( 'manual', el.autorun.checked ? null : '1' );
	} );
	el.autorun.checked = storageGet( 'manual' ) !== '1';

	el.showInvisible.addEventListener( 'change', () => {
		state.showInvisible = el.showInvisible.checked;
		storageSet( 'showInvisible', state.showInvisible ? '1' : null );
		writeURL();
		drawTree();
		drawInfo();
		for ( const message of el.log.querySelectorAll( '.text' ) ) {
			message.textContent = show( message.dataset.raw );
		}
	} );
	el.selector.addEventListener( 'input', applySelector );

	el.copyLink.addEventListener( 'click', () => copy( el.copyLink, location.href ) );
	el.copyTree.addEventListener( 'click', () => {
		if ( lastTree ) {
			copy( el.copyTree, treeAsText( lastTree.tree ) );
		}
	} );
	el.copyWpt.addEventListener( 'click', () => {
		if ( lastTree ) {
			copy( el.copyWpt, treeAsWpt( lastTree.tree ) );
		}
	} );
	el.clearLog.addEventListener( 'click', () => el.log.replaceChildren() );

	render();
}

function updateLogHint() {
	el.logHint.textContent = state.scripting
		? ''
		: 'Scripting is off: test scripts don\'t run, so w() and console output never appear. Viewer errors still show here.';
	if ( state.scripting ) {
		el.logHint.append(
			'Call ',
			makeCode( 'w(s)' ),
			' from the test page to print here. ',
			makeCode( 'console' ),
			' calls and uncaught errors show up too.',
		);
	}
}

function applySelectorError() {
	const error = validateSelector( state.selector );
	el.selectorError.hidden = ! error;
	el.selectorError.textContent = error ?? '';
	if ( error ) {
		state.selector = '';
	}
}

init();
