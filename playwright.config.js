// @ts-check
const { defineConfig } = require( '@playwright/test' );

const PORT = 8123;

module.exports = defineConfig( {
	testDir: 'tests',
	forbidOnly: Boolean( process.env.CI ),
	reporter: process.env.CI ? [ [ 'github' ], [ 'html', { open: 'never' } ] ] : 'list',
	use: {
		baseURL: `http://127.0.0.1:${ PORT }`,
		// The Chrome already installed on the machine; GitHub's ubuntu-latest image has one.
		channel: 'chrome',
		trace: 'retain-on-failure',
	},
	webServer: {
		command: `python3 -m http.server ${ PORT } --bind 127.0.0.1 --directory site`,
		url: `http://127.0.0.1:${ PORT }/`,
		reuseExistingServer: ! process.env.CI,
	},
} );
