---
name: release-lomo-mobile
description: Pull the latest lomorage/lomo-mobile code and build or publish its iOS or Android release using the repository's scripts. Use for Lomorage mobile version bumps, App Store Connect uploads, and Google Play releases.
---

# Release Lomorage mobile

Work from the repository root. Use the requested platforms and store tracks. The existing repository scripts handle the actual build and upload.

## Select the release version

- Check the working tree and fetch `origin`. Fast-forward local `master` to `origin/master` when the checkout is clean. Preserve local work and use the protected-branch PR workflow in `CONTRIBUTING.md` for any needed tracked change.
- Read the version and build identifiers from `app.json` and cross-check `package.json` and `package-lock.json`. If a version bump is already merged for the intended release, verify store or upload history and use that version when it is still pending. Use `bump-version.js` when the release needs a new version. Running it with the same version also increments the iOS build number.
- Confirm GitHub CI for the chosen commit and run the repository's simulator release gate in `.claude/skills/sim-e2e/SKILL.md` before publishing. Paths in this skill are relative to the checkout root. Use the Rosetta x86_64 simulator with a disposable lomod on port 8100. Verify the actual address before tapping Log In because the form can have a prefilled server even on a fresh simulator. Keep the real server and its data out of the test.

## iOS on the Mac

1. Reuse the main checkout's generated `ios/`, Pods and build cache. Refresh locked dependencies if they changed. After Expo config, plugin or native dependency changes, run the iOS prebuild and update Pods as needed. Check the generated Info.plist and Xcode marketing version and build number against `app.json`.
2. Check `BUNDLE_FROZEN=true bundle check` before starting the native build. If a locked gem is available in the local gem cache, verify its checksum against `Gemfile.lock` and install it into a scratch gem directory. Prepend that directory to `GEM_PATH` for the release invocation.
3. Run `./build_and_deploy_ios.sh` from the repository root. It builds and exports via Fastlane and uploads using the configured Apple credentials. Keep credential values out of tool output. If there is already a signed IPA for this release, inspect its embedded Info.plist for the exact bundle ID, marketing version and build number. Place the verified IPA at `ios/build/lomomobile.ipa` and reuse the matching archive by setting `GYM_SKIP_BUILD_ARCHIVE=true GYM_SKIP_PACKAGE_IPA=true GYM_ARCHIVE_PATH=/path/to/archive.xcarchive` when calling the script. Fastlane 2.240.1 rejects `app-store-connect` as its export method. The repository's default Fastlane export and Xcode's direct `-exportArchive` each accept their respective method.
4. Verify Apple acknowledged the upload and record the delivery ID when available. Check the upload log before retrying an interrupted command. The script's confirmed upload leaves the build processing in App Store Connect. Report App Review or public availability only when verified separately.

## Android on the release workstation

- Check the SDK, upload keystore and Play service account availability up front. Read `.claude/skills/release-android/SKILL.md` for track checks, generated Gradle version sync and internal-track deployment. Keep Play edits sequential and confirm the artifact's version code before uploading.
- Use `scripts/release-android-prod.sh` for an authorized direct production rollout or the documented Fastlane promotion lane for an existing internal build. Verify the resulting production version code and distinguish Play acceptance from public availability.
