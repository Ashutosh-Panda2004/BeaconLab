# Contributing

Run the full local suite before opening a pull request:

```bash
npm ci
npm test
npx playwright install --with-deps chromium
npm run test:e2e
```

New behavior needs a test at the lowest layer that can prove it. Privacy, authorization, expiry, and precision changes need API-level coverage as well as unit coverage where a pure rule exists.
