# Portable destination claims (draft)

[DOMStack #353](https://github.com/bcomnes/domstack/pull/353) prevents cooperating builds and watchers from writing to the same or nested output directories.
It currently uses `fs-native-extensions`, whose published `1.5.5` package does not provide the Linux x64 musl prebuild that the loader expects on Alpine.
Move the reusable claim mechanism to `@domstack/sync` using Node's filesystem APIs, then wire DOMStack's builder and watcher to it in a follow-up PR.
This draft does not implement the API or CLI below.

## Ownership protocol

- Add a dedicated `createDestinationClaimRegistry()` API for claiming, inspecting, and releasing output destinations.
  Do not use `createSessionRegistry()` as the source of ownership: discovery leases can expire while a paused process still owns the output.
- Canonicalize the destination, including existing symlinked ancestors when the output does not yet exist.
  Preserve DOMStack's conservative case and Unicode handling and reject destinations that overlap the claim store.
  Compare path components so `public` conflicts with `public/blog` but not `public-old`.
- Use a private, per-user local claim store with a stable default independent of `TMPDIR` or the discovery registry.
  Do not claim coordination across users, hosts, or isolated containers with separate stores.
- Serialize the overlap check and record creation under a short registry gate acquired with atomic `mkdir`.
  Publish each complete claim via a same-directory temporary file and atomic rename before dropping the gate.
  A claim should contain a random ID, canonical path, PID, start timestamp for diagnosis, and writer kind.
  The gate protects registry mutations only; unrelated output trees can build concurrently.
- Acquire before cleanup or writes and release only after outstanding writes have drained.
  Serialize release under the same gate and require the original claim ID so a late release cannot delete a successor's record.
- Fail closed on malformed records or an abandoned gate.
  Never reclaim based on elapsed time, an expired discovery lease, or lack of heartbeat.
  A PID that still exists, is inaccessible, or cannot be checked is not evidence that a claim is safe to clear.

## Recovery UX for the DOMStack CLI follow-up

A conflict error should print the blocked path, the **owner's** canonical path, PID, and claim ID, plus exact commands to inspect and clear that ID.
A conflict with a parent output may need clearing the parent's claim rather than the attempted destination.
Only suggest the gate recovery path for a registry gate error.

Example destination conflict (proposed commands):

```text
DOMSTACK_DESTINATION_IN_USE: /work/site/public/blog is covered by /work/site/public
Owner: watcher, PID 4312, claim <claim-id>
Stop the owning build or watcher, then retry. If it exited without releasing the claim:
  domstack claims inspect <claim-id>
  domstack claims clear <claim-id>
```

1. Stop the owner normally if it is still running and retry the build.
2. If the process crashed, inspect the printed claim ID and confirm the destination and owner.
3. Run `domstack claims clear <claim-id>` and retry.
   The command must re-read the same claim under the registry gate, refuse a replaced or unknown claim, and clear only when the recorded local PID can be confirmed absent.
   If the PID is live, reused, or inaccessible, the command must refuse and explain the offline recovery path rather than offering a live override.

If the gate is abandoned, its owner metadata is missing, or PID reuse prevents a normal clear, stop **all** DOMStack writers sharing that store and disable anything that could restart them before attempting offline recovery.
The error should print the store path and the specific gate or claim involved.
Provide a separate offline-only recovery command (proposed `domstack claims repair --offline`) that previews what it would change and requires explicit confirmation after the operator has quiesced all writers.
It should repair the gate or selected affected records, never delete generated site output, and never be suggested while any writer could still acquire or hold a claim.
There is no safe online override for an ambiguous owner.

## Acceptance criteria

- Exercise the protocol with separate processes on macOS, Windows, and both glibc and musl Linux, without an addon or a system locking command.
- Prove that identical, nested, and symlink-aliased destinations conflict in either acquisition order, while siblings can proceed together.
- Cover a paused owner, a killed owner, a crash between gate acquisition and claim publication, malformed records, and recovery that cannot remove a successor's claim.
- In the DOMStack follow-up, test that the conflict diagnostic contains usable recovery instructions and that rejected builds never clean the destination.
- Keep old native-lock and new filesystem-claim builds from silently writing to the same destination during migration.
  Document that all writers sharing a destination must be stopped and upgraded together unless an explicit interoperability mechanism is implemented.
