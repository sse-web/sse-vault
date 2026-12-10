# SSE Vault desktop

Electron application for Windows, macOS and Linux. It is a client of the existing SSE Vault API (same server, same
sign-in, same vault format as the web and mobile apps); it adds no backend of its own.

Full documentation (architecture, security model, packaging and signing, test status): **`../docs/PHASE5_DESKTOP_APPLICATION.md`**.

```
cd desktop
npm install
SSE_VAULT_API_BASE=http://127.0.0.1:3000 npm run dev   # against a local server (http is accepted for loopback only, and only unpackaged)
npm run dist:win | dist:mac | dist:linux               # installers in desktop/release (build each OS on that OS)
```

Logic that does not need Electron lives in `src/core` and is covered by `../tests/phase5-*.test.ts`
(`npx tsx --test tests/phase5-*.test.ts` from the repository root; no `npm install` needed in `desktop/` for those).
