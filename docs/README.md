# SelfBench Docs

This directory is a standalone [Mintlify](https://mintlify.com/) site. It uses the same `docs.json`/MDX layout as `dari-mono/dari-docs`; it is not served by the SelfBench API.

Requires Node.js 22 or 24 (Mintlify does not support Node.js 25).

```bash
cd docs
npm ci
npm run dev
npm run validate
```

## API Reference

`openapi.json` defines the endpoint pages. Add each operation to the matching group in `docs.json`. Check the method, path, security, and examples against the route handler. Mintlify builds URLs from the tag and summary, so redirect old URLs when renaming either. The hidden Usage Notes group preserves existing guides and section links.

Run `npm run validate` and `npx mint broken-links --check-anchors --check-redirects`. Restart the local preview after changing the spec and check a generated page for request and response panels.

## Publishing

To publish, connect `mupt-ai/self-bench` to a Mintlify project with **docs** as its documentation directory. Configure the production domain in Mintlify and DNS; no docs domain is assumed here. The CI docs job checks the build and internal links on every PR.
