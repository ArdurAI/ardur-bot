---
title: "Bot decision evidence"
description: "Ardur can record signed evidence of a bot's tool decisions. Recording is off by"
source_path: "docs/governance.md"
---

> [Source: docs/governance.md](https://github.com/ArdurAI/ardur-bot/blob/__ARDUR_BOT_SOURCE_REF__/docs/governance.md). Edit the source file, then run `python3 site/scripts/sync_docs.py` to refresh this page.

Ardur can record signed evidence of a bot's tool decisions. Recording is off by
default. A space owner can turn on **Record evidence of bot decisions** in the
Dashboard's Governance panel on web or desktop. Other members can see whether
recording is on, but cannot change it. Turning recording on does not backfill old
runs; turning it off does not remove evidence already recorded.

## What is recorded

When recording is enabled, Ardur appends one signed record for each observed tool
decision: allowed, asked, approved, denied, expired, or unanswered. A request and
its later approval or denial are separate decisions, not duplicate tool executions.
Each record includes the tool, action class, a redacted target, decision and policy
metadata, timestamps, run identity, and hashes of the arguments. The argument
values themselves are never included in the decision journal. Targets are reduced
and redacted, not a copy of the original arguments.

Records are chained in order and signed with the space's key. At the end of a run,
Ardur signs a seal naming the final record and decision totals. Evidence recording
failures are counted as gaps; a bot's successful run does not by itself mean its
evidence is complete or verifies. Argument hashes are commitments, not encryption,
and can reveal guesses about predictable inputs. Downloaded evidence is not
encrypted; treat its remaining metadata as potentially sensitive.

## What verification proves

With a public key obtained through a trusted channel, a valid chain and seal show
that these records were signed by the holder of the space's key and were not
edited, reordered, removed from the middle, cut short, or extended after that
seal. The seal matters: checking a chain alone cannot detect a removed tail.

Verification does **not** prove that the app is honest, that every real event was
recorded beyond what the app saw, that the recorded rules or decisions were
correct, that a tool actually ran, what happened inside a tool, or that its results
were true. Anyone holding the private key can sign a different complete history.
A verified journal records decisions, not proof of safety or successful execution.

The public key in the same download is not an independent trust anchor. Before
trusting a result, compare its fingerprint with one the owner publishes through a
channel you already trust. A replacement bundle containing a replacement key can
verify against itself. The app lets the owner copy or share the active signing key's
fingerprint and export a public-only identity card separately from a bundle. The
card contains the existing SHA-256 public-key fingerprint, its space scope, and
the key version. Compare it through a channel you already trust; sharing it
alongside the bundle does not create an independent trust anchor.

## Replacing or revoking the signing key

A space owner can replace the signing key from the **Signing identity** dialog on
web, desktop, or the owner's phone session. Replacement is atomic against the key
the owner saw, so two replacements cannot race. Runs already admitted keep
signing with the key that admitted them and still verify against its retained
public key; new runs sign with the new key.

In an emergency the owner can revoke the key instead. The revocation is recorded
with its date and reason, signing with the revoked key stops at once — an
admitted run stops signing further records and reports the gap — and records
signed during or after the revocation second are reported untrusted. Earlier
records still verify against the retained public key. After a bare revocation nothing
signs again until the owner authorizes a replacement. Paired devices and members
cannot replace or revoke a key.

Old public keys are kept for historical verification and journals are never
rewritten. The identity card shows the key version and the key history
(public-only): each version with its state — active, replaced, or revoked — and
its dates.

Open a run's evidence status to see **Signing identity**. Web and desktop offer
**Copy fingerprint** and **Export identity card**. Phone offers **Share fingerprint**
and exports the card through the native share sheet, including in paired mode.
The card contains no public-key PEM, private key, or secret-store references.

Enter the fingerprint received through a trusted channel in **Expected fingerprint**
and choose **Check key**. The app checks the run's chain and seal and reports
**Signed by the expected key**, **Signed by a different key**, or
**No expected key given; self-consistent only**. A different key is not a match,
even when its signatures verify. Failed or unsealed evidence never receives a
successful signer result. The comparison checks the run's signing key, which may
differ from the active identity card's key; it does not change the run-state labels.
The `evidence.runSummary` verification option accepts `expectedFingerprint` without
changing any signed records or bundle files. Offline package verifiers also accept
an optional expected fingerprint.

## Run states

Web, desktop, and mobile use the same evidence state definitions. No status is
shown for **Evidence off**, preserving the normal conversation when nothing was
recorded.

| State | Meaning |
| --- | --- |
| Evidence off | No recorded decisions, seal, or reported gaps. Recording may be disabled or the run may not yet have recorded its first decision. |
| Recording | The run has evidence and has not finished. A final seal is not available yet. |
| Not sealed | The run finished but no valid end-of-run seal is available yet. Sealing may still be pending or may have failed. |
| Verified | The server checked the chain and seal successfully, with no reported gaps. |
| Evidence gap | The chain and seal verify, but the app reports missed evidence writes. Inspect the status for the number of gaps. That count is app-reported, not independent proof of completeness. |
| Check failed | Verification failed. Details contain failure codes only, not journal contents. |

A verification failure takes precedence over recording or sealing status. A
completed bot response is not a substitute for checking its evidence.

## Download a run

On web and desktop, open the bot response's **More** menu and choose **Download
evidence**. The action appears only when the run has a valid seal. A member may
download only runs they can already see; space membership does not open another
member's private thread. Unsealed, absent, or failed evidence returns a conflict
with its state instead of an invalid archive.

On mobile connected directly to a server, tap a sealed run's evidence status,
choose **Download evidence**, and save or share through the system share sheet.
The temporary cache file is removed after sharing. In paired-device mode the
status remains available, but download is left to web or desktop because the
paired RPC transport does not carry HTTP archive downloads.

The archive is named `ardur-evidence-<runId>.tar.gz` and contains exactly:

- `journal.jsonl`: signed decision records in recorded order.
- `seal.jwt`: the signed end-of-run seal.
- `evidence-public.pem`: the space's public key.
- `README.md`: bundle instructions and trust limitations.

## Check without the app

Install the independent [Ardur Evidence checker](https://github.com/ArdurAI/ardur-evidence).
It needs Python 3.10 or newer. On macOS or Linux, these lines install it in a folder of
its own (Debian and Ubuntu may first need the `python3-venv` package):

```sh
python3 -m venv ardur-checker
. ardur-checker/bin/activate
python3 -m pip install ardur
```

Extract the archive to a new folder, compare the public key fingerprint with the
owner's trusted published fingerprint, and run this command from that folder in the same
terminal window (all of these commands are also in the bundle's README):

```sh
ardur verify --chain-only --receipt-public-key evidence-public.pem --seal seal.jwt journal.jsonl
```

A bundle that passes prints `VERIFIED_CHAIN_ONLY`. This means the records were not
changed after they were sealed with this key. Compare the key with one you trust to know
whose records they are. A changed bundle prints `"valid": false` with the reason.

If you see a list of commands such as `ardur pair` and `ardur send` instead, that is the
[command-line tool](/docs/cli/) that sends tasks to your bots, which is also called `ardur`.
Go back to the folder where you created `ardur-checker`, activate it again (the second
line above), then return to the bundle's folder and repeat the command.

This is the bundle format's `EVIDENCE_CHECK_COMMAND`. The checker runs independently
of Ardur and checks the downloaded chain and seal; the app's status is not the
checker result. To derive the key fingerprint used as the key ID, hash the public
key's SPKI DER bytes with SHA-256:

```sh
openssl pkey -pubin -in evidence-public.pem -outform DER | openssl dgst -sha256
```

Compare all hexadecimal digits with the owner's `sha256:<hex>` fingerprint. A
successful check against an untrusted downloaded key establishes internal
consistency, not the identity or honesty of the signer.

Not included: encrypting stored evidence, a second
signer (the computer that ran the tool), or a public place to publish the key
fingerprint. Spend and risk gates are not implemented by decision recording.
