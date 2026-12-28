# Wikisource Toolkit

[Описание на русском](README.md)

**Wikisource Toolkit helps digitize books, periodicals and archival materials.** Compare existing OCR text with page scans, assemble articles across pages, publish them to Wikisource and export a plain-text archive for search and analysis.

The [archive](docs/queue.md#архив) keeps each article in a single `.txt` file, even when it spans several pages. Use a file search tool to find a name or quotation across volumes. The JSON catalog (`catalog.json`) connects each file to its edition, volume, article title, verified Wikisource revision and original wikitext (`.wiki`).

The toolkit runs locally with Bun and TypeScript. It grew out of work on the first edition of the Great Soviet Encyclopedia on Russian Wikisource.

```sh
bun run demo
bun test
bun run wst --help
```

The demo runs against a local MediaWiki mock with three original sample pages. Open `.demo/review/index.html` for the scans, rendered previews and OCR changes. See `.demo/vols/07/checks.jsonl` for the corresponding decisions and `.demo/vols/07/manifest-pages.jsonl` for the publication plan.

`bun run wst batch` stages new articles from a manifest into a separate directory, pins the source revisions and draft text, and produces HTML and JSONL review output. The publication command requires the reviewed plan's SHA-256 and a limit. The audit command compares the journal with live revisions. See the [batch workflow](docs/workflows.md#партия-с-фиксированным-планом) and [versioned formats](docs/formats.md#форматы-партии-v1).

Version 0.5 adds [edition profiles](docs/editions.md), editorial approval records, issue and document identifiers, CSV totals and cell checks, and strict word error rates. Try `bun run wst edition build --input examples/edition/project.json --out .demo/sample-edition` with a fresh output directory.

Version 0.4 adds [queue and archive commands](docs/queue.md). Use `wst queue init` to split a manifest into numbered batches, `queue status` for progress, and `archive export` to save verified revisions as wikitext and plain text with SHA-256 checksums.

- [Russian workflows](docs/workflows.md) for proofreading, preparing transclusions, and reviewing edits.
- [Data formats and JSON Schemas](docs/formats.md) for programmatic use.
- [OCR evaluation](docs/evaluation.md) with an offline sample and a reproducible input format.
- [Wordlist extraction](docs/wordlists.md) from coordinate OCR and two-column PDF text.

The example needs neither wiki credentials nor network access. Production publication requires an explicit flag and credentials, while transclusion previews use MediaWiki's parse API. The scripts use edition-specific names and templates, which need adapting for other collections. The code is available under [MIT](LICENSE).
