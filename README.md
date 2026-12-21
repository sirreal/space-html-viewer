# Live DOM Viewer

[Live DOM Viewer](https://live-dom-viewer.sirre.al/) shows the DOM the browser builds from HTML, a sandboxed preview and a script log. It is based on [Ian Hickson’s Live DOM Viewer](https://software.hixie.ch/utilities/js/live-dom-viewer/).

Spacefast publishes `site/` directly using `sf.jsonc`. No build or install step is needed.

Run `python3 -m http.server --directory site` and open <http://localhost:8000/>.

## Tests

Run the Playwright tests with Node.js, Python 3 and Google Chrome installed.

```sh
cd tests
npm ci
npm test
```

Playwright starts a local server on port 8123.
