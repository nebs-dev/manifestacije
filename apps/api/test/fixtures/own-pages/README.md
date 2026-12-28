# Own pages of real events

Public pages of the registered sources, saved on 27 December 2026, and what
each of them says about its event. They reproduce the defect in which the first
`<article>` of a page, often the card of another story, was read as the page.

- `expected.json`: per page, written down by hand from the page's text: the
  first start, the end or every term, the price, a phrase of the page's own text
  and headings of other stories that stand on the same page and must stay out.
  `reads` is `over` (nothing ahead), `asks` (only a reader can settle it) or
  `nothing` (the text names no day). A page is read as of the day it was
  published, or as of 27 December 2026 where it does not say.
- `html.json.br`: the pages, as `{ address: html }`, Brotli-compressed. Scripts,
  styles, pictures and unused attributes are cut; e-mail addresses and mobile numbers are replaced.
  All 75 read the same as the full pages they were cut from.
