# Haven 2.0 — Phase 1 implementation notes

**Branch:** `feature/haven-2-0`  
**Scope:** flexible property records, uncapped unit/building entry, clean workspace defaults, and legacy-state compatibility.

## Implemented in this milestone

- Removed the application-wide maximum of 150 buildings.
- Removed the application-wide limit of 36 units per building from manual unit entry and CSV validation. Duplicate unit numbers within the same property/building are still rejected.
- Kept the 36-unit "Add building" action as a starter template only; it is not a capacity limit.
- Added a version marker (`modelVersion: 2`) and an optional `structures` collection. Structure records can contain optional floor records without requiring every property to use a building/floor hierarchy.
- Fresh state follows the existing `sampleData: false` launch configuration: it starts with no properties, units, charges, payments, maintenance work orders, violations, or property groups. A generic local workspace administrator and built-in role definitions remain so the prototype can render its permission-aware interface.
- Demo property data is still available only when the explicit sample-data configuration is enabled.
- Fixed the empty-properties fallback so it no longer silently re-seeds the Disiplina Village demo property.
- Added a compatibility recovery path: if an older saved workspace has unit records but no property list, property records are reconstructed from the distinct saved unit property IDs. Existing unit records retain their legacy property association and numbering defaults.

## Validation added

- `node --check app.js`
- `node --test tests/property-model.test.mjs`
- GitHub Actions workflow: `.github/workflows/haven-validation.yml`

The application source was syntax-parsed and the five equivalent source-contract checks passed during implementation. A GitHub Actions run had not yet appeared when this note was written, so the committed workflow result remains pending.

## Not yet complete

This is a first Phase 1 increment, not the full flexible-property release. The optional structures/floors collection is normalized and versioned, but the UI does not yet provide full structure/floor management. Custom property categories, a complete property-type-specific hierarchy editor, and end-to-end browser tests remain open work.

## Safety boundaries

- Work is isolated to `feature/haven-2-0`.
- No production branch merge, deployment, live Supabase data change, payment activation, or destructive migration was performed.
