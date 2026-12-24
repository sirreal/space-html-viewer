// @ts-check
const { test, expect } = require( '@playwright/test' );

/**
 * URL for the given state: #[scripting=off&]html=…
 *
 * @param {string} html
 * @param {string} [prefix] Other fragment parameters, such as 'scripting=off&'.
 */
const at = ( html, prefix = '' ) => `/#${ prefix }html=${ encodeURIComponent( html ) }`;

/**
 * The DOM view as indented text, one node per line: label, then the node
 * value if it has one. Polled, because the view redraws as the frame reports.
 *
 * @param {import('@playwright/test').Page} page
 */
const tree = ( page ) =>
	expect.poll( () =>
		page.locator( '#dom-tree' ).evaluate( ( root ) => {
			const lines = [];
			const walk = ( ul, depth ) => {
				for ( const li of ul.children ) {
					const label = li.querySelector( ':scope > code, :scope > mark > code' )?.textContent ?? '';
					const value = li.querySelector( ':scope > pre' )?.textContent;
					lines.push( '  '.repeat( depth ) + label + ( value === undefined ? '' : ` ${ JSON.stringify( value ) }` ) );
					for ( const sub of li.querySelectorAll( ':scope > ul' ) ) {
						walk( sub, depth + 1 );
					}
				}
			};
			walk( root, 0 );
			return lines.join( '\n' );
		} )
	);

for ( const scripting of [ true, false ] ) {
	const mode = scripting ? 'scripting on' : 'scripting off';
	const prefix = scripting ? '' : 'scripting=off&';

	test( `renders the tree, ${ mode }`, async ( { page } ) => {
		await page.goto( at( '<p>a', prefix ) );
		await tree( page ).toBe( [ 'HTML', '  HEAD', '  BODY', '    P', '      #text "a"' ].join( '\n' ) );
	} );

	test( `sandboxes the rendering frame, ${ mode }`, async ( { page, context, baseURL } ) => {
		await context.addCookies( [ { name: 'secret', value: 'parent-cookie', url: /** @type {string} */ ( baseURL ) } ] );
		await page.goto( at( '<p>a', prefix ) );
		await tree( page ).toContain( 'P' );

		// The data: frame, plus the nested about:blank frame that renders
		// with scripting off.
		const frames = page.frames().filter( ( f ) => f !== page.mainFrame() );
		expect( frames.length ).toBe( scripting ? 1 : 2 );
		for ( const frame of frames ) {
			const result = await frame.evaluate( () => {
				const attempt = ( fn ) => {
					try {
						return `read: ${ fn() }`;
					} catch ( e ) {
						return e instanceof Error ? e.name : String( e );
					}
				};
				return {
					origin: self.origin,
					cookie: attempt( () => document.cookie ),
					parent: attempt( () => window.top?.document.title ),
				};
			} );
			expect( result ).toEqual( { origin: 'null', cookie: 'SecurityError', parent: 'SecurityError' } );
		}
	} );
}

test( 'highlights each matching element with its attributes and without its children', async ( { page } ) => {
	await page.goto( at( '<div id=outer><div id=inner>Text</div></div>', 'selector=div&' ) );
	await expect( page.locator( '#dom-tree mark' ) ).toHaveText( [ 'DIV id="outer"', 'DIV id="inner"' ] );
} );

test( 'shows control pictures and Unicode code points in text nodes', async ( { page } ) => {
	await page.goto( at( '<p> \t\n\x7f\u0081\u00a0\u200b\u2800\u{e0100}e\u0301', 'invisible&' ) );
	await expect( page.locator( '#dom-tree .nodeValue' ) ).toHaveJSProperty(
		'textContent',
		'␠␉\t␊\n␡⟦U+0081⟧⟦U+00A0⟧⟦U+200B⟧⟦U+2800⟧⟦U+E0100⟧e\u0301'
	);
} );

test( 'leaves the space in the DOCTYPE label unmarked', async ( { page } ) => {
	await page.goto( at( '<!DOCTYPE html>', 'invisible&' ) );
	await expect( page.locator( '#dom-tree .t10' ) ).toHaveAttribute( 'title', '(1) DOCTYPE: html' );
} );

test( 'toggling invisible characters updates existing log entries', async ( { page } ) => {
	await page.goto( at( '<script>w("a b")</script>' ) );
	const message = page.locator( '#log .text' );
	await expect( message ).toHaveText( 'a b' );

	const toggle = page.locator( '#show-invisible' );
	await toggle.check();
	await expect( message ).toHaveText( 'a␠b' );
	await toggle.uncheck();
	await expect( message ).toHaveText( 'a b' );
} );

test( 'scripting toggle changes how <noscript> parses', async ( { page } ) => {
	const html = '<body><noscript><p>x</p></noscript>';

	await page.goto( at( html ) );
	await tree( page ).toContain( '    NOSCRIPT\n      #text "<p>x</p>"' );

	await page.locator( '#scripting' ).uncheck();
	await tree( page ).toContain( '    NOSCRIPT\n      P\n        #text "x"' );
} );

test( 'w(), console and uncaught errors reach the log', async ( { page } ) => {
	await page.goto( at( '<script>w(1); console.log("c"); undefinedFunction();</script>' ) );
	const log = page.locator( '#log > li' );
	await expect( log ).toHaveText( [ '1', 'log c', /^error Uncaught ReferenceError: undefinedFunction is not defined/ ] );
} );

test( 'defaults to the doctype only when the URL omits HTML', async ( { page } ) => {
	await page.goto( '/' );
	await expect( page.locator( '#input-html' ) ).toHaveValue( '<!DOCTYPE html>' );

	await page.goto( at( '' ) );
	await expect( page.locator( '#input-html' ) ).toHaveValue( '' );
} );

test( 'the URL keeps markup and settings across a reload', async ( { page } ) => {
	const html = '<!DOCTYPE html><p>a+b & c</p>\n\t100% #frag ?q=1&x=2 html=y ñ 😀';
	await page.goto( at( html, 'selector=p&invisible&scripting=off&' ) );
	await tree( page ).toContain( 'P' );
	const url = page.url();

	await page.reload();
	await expect( page.locator( '#input-html' ) ).toHaveValue( html );
	await expect( page.locator( '#selector' ) ).toHaveValue( 'p' );
	await expect( page.locator( '#show-invisible' ) ).toBeChecked();
	await expect( page.locator( '#scripting' ) ).not.toBeChecked();
	expect( page.url() ).toBe( url );
} );

test( 'changing the fragment re-renders', async ( { page } ) => {
	await page.goto( at( '<p>a' ) );
	await tree( page ).toContain( '    P' );

	await page.evaluate( () => {
		location.hash = `html=${ encodeURIComponent( '<b>hc</b>' ) }`;
	} );
	await tree( page ).toContain( '    B\n      #text "hc"' );
	await expect( page.locator( '#input-html' ) ).toHaveValue( '<b>hc</b>' );
} );

test( 'skipping to the DOM keeps the document and settings', async ( { page } ) => {
	await page.goto( at( '<p>Example', 'selector=p&scripting=off&' ) );
	await tree( page ).toContain( 'Example' );
	const url = page.url();
	await page.keyboard.press( 'Tab' );
	await expect( page.locator( '.skip' ).first() ).toBeFocused();
	await page.keyboard.press( 'Tab' );
	await page.keyboard.press( 'Enter' );
	await expect( page.locator( '#dom-view-heading' ) ).toBeFocused();
	await expect( page ).toHaveURL( url );
	await tree( page ).toContain( 'Example' );
} );

test( 'links to sirre.al, Spacefast and the project repository', async ( { page } ) => {
	await page.goto( '/' );
	await expect( page.getByRole( 'link', { name: 'sirre.al' } ) ).toHaveAttribute( 'href', 'https://sirre.al/' );
	const footer = page.getByRole( 'contentinfo' );
	await expect( footer.getByRole( 'link', { name: 'Made with Spacefast' } ) ).toHaveAttribute( 'href', 'https://spacefast.com/' );
	const github = footer.getByRole( 'link', { name: 'GitHub', exact: true } );
	await expect( github ).toHaveAttribute( 'href', 'https://github.com/sirreal/space-html-viewer' );
	await expect( github.locator( 'svg[aria-hidden="true"]' ) ).toBeVisible();
} );
