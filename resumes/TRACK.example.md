# Resume Tracks

This folder holds the plain text of each resume track, one file per track: `resumes/<track id>.md`
(for example `resumes/marketing.md` for a track with the id `marketing`). Every posting is scored
against each enabled track, and the report names the best one.

You do not write these files by hand. Upload a PDF per track in the hub under Resumes, or set
`resumes.tracks[].pdf` in `config.json` and run `npm run resume:sync`; the text is extracted
locally with pdftotext. The `.digest.md` files next to them are short summaries the prescreen
reads, rebuilt when a resume changes.

Everything here except the `.example.md` files is ignored by Git and stays on your Mac. Do not
put API keys, passwords, or other secrets in a resume.
