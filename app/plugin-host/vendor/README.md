# Offline build inputs

These local npm archives are generated from [momo-plugin at 641b341](https://github.com/Momoyeyu/momo-plugin/tree/641b341). Each carries the upstream license and notices. The host lockfile records their SHA-512 integrity. No sibling checkout, lifecycle scripts or native QQ installation are needed to install this host.

| Input | Role | Staged in the desktop |
| --- | --- | --- |
| `@momoyeyu/im-sdk` | IM v1 validation, projections and result vocabulary | Only `index.mjs` and its notices |
| `@momoyeyu/qq-fixture` | Development tests using the real adapter against an inert native API | No |

To refresh, use the reviewed plugin revision, Node 24.24.0 and npm 11.21.3. Run these in a clean plugin checkout with `OUT` set to an empty absolute directory.

```sh
(cd im-sdk && node prepare-notices.mjs && npm pack --offline --ignore-scripts --pack-destination "$OUT")
node scripts/pack-qq-fixture.mjs "$OUT"
```

Review the inventories, update the archives and corresponding `file:` pins together, then run `npm ci --ignore-scripts` and `npm test` in `app/plugin-host`. Keep the fixture as a development dependency. Its tests run on the plugin side under `qq/test`. For legacy compatibility the host fixtures can instead consume a verified, isolated QQ installation via `QQ_FIXTURE_SIGNED_ROOT`. Never point a test at a live profile.
