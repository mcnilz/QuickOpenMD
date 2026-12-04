# Project language

Use English for all project content, including app labels and messages, documentation, issues, and release notes.

# GitHub Actions

For CI security, use only GitHub-hosted runners with GitHub-published images for all GitHub Actions jobs.

# Dependency licensing

Review additions, updates, removals, and replacements in dependency manifests, lockfiles, vendored code, bundled assets, and the Windows release toolchain. Check direct and transitive dependencies plus code inside prebuilt bundles.

1. Compare exact versions against the current review in `licenses/review.json` and inspect the licenses and notices in the original artifacts. Record the terms chosen for dual-licensed components. Resolve unclear provenance, incompatible terms, or unavailable required source before accepting the change.
2. Update `THIRD-PARTY-NOTICES.txt` with the terms and notices for shipped components. Verify that every required source URL or accompanying archive matches the shipped version. List bundled archive paths under `third-party-source/` with the upstream HTTPS URL on the next line, following the existing indentation. Record those names, URLs, and SHA-256 hashes in the review, and update the reviewed frontend inventory and toolchain as affected.
3. After the review, run `npm run --silent licenses:inputs`. Copy the hashes into `inputs` and use `assessmentFor` as `assessment.for`. Record the evidence in `assessment.finding`, set `assessment.notices` to `updated` or `unchanged`, and provide `assessment.unchangedReason` when the notices stay the same. Run `npm run licenses:check` and `npm test`. For changes affecting Windows distribution, run `npm run release:windows` and check the ZIP and **Third-Party Licenses** in the freshly built executable.
