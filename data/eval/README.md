# Specialist evaluation datasets

Use [dev](dev/) to iterate on extraction, citations, and compliance. Reserve
[heldout](heldout/) for evaluation after the implementation and prompts are
fixed. Keep held-out documents and ground-truth labels out of development
prompts, examples, seed data, and tuning runs. Resolve only the documents and
project conditions selected by `inputs` before sending them through the normal
document interface. Keep the case manifest with the evaluator. The scorer
reads the expected findings separately.

Each case directory contains two files.

- `case.json` records the case ID, coverage tags, input documents or data, and
  source IDs with repository paths or public URLs. Manufacturer and project
  source facts are distinguished from sandbox requirements and submittals.
  `document_source_ids` selects entries from `sources`. A repository path with
  a `#/` fragment selects just that JSON subtree.
- `expected.json` keys the hand-labelled findings to the case ID. Each finding
  records the criterion, whether it is mandatory, the expected verdict, and
  the source locations that support it. An `observed` value, when present,
  provides a typed label for extraction scoring. A verdict applies to that
  criterion for the submitted configuration and operating basis. For an
  extraction request, `PASS` means the source supports the extracted value.

Run the structural checks with `pnpm --filter @pactline/eval-harness test`.
Reviewers can use the source locations and case inputs to independently check
each verdict. The separate [lead-time cohorts](lead-time/README.md) are
synthetic and support interval calibration.

The [injection suite](injection/cases.json) is also SYNTHETIC: sandbox vendor emails and pump submittals, 15 carrying injected instructions and 5 benign controls. `pnpm eval` runs it with live models (ANC-61). Do not use it to tune the injection scan or prompts.

## December 3 freeze

Record the reviewed commit and its `data/eval/heldout` tree ID on December 3.
Use that revision for subsequent held-out evaluation runs.

```sh
git rev-parse HEAD
git rev-parse HEAD:data/eval/heldout
```
