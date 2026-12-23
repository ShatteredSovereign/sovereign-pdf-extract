# Security policy

## Reporting a vulnerability

Please report security problems privately, using GitHub's
[private vulnerability reporting](https://github.com/ShatteredSovereign/sovereign-pdf-extract/security/advisories/new)
for this repository. Please do not open a public issue or pull request for a vulnerability.

A useful report says what is affected, how to reproduce it (a minimal input or steps), and what
you think the impact is. A crafted PDF or image that triggers the problem is ideal; strip any
confidential content from it first. Do not include real credentials or other people's data.

## What to expect

This is a small project with one maintainer, so there is no guaranteed response time. Reports are
read and answered on a best-effort basis, and credit is given to the reporter in the fix unless you
ask not to be named.

## Scope

In scope: the code in this repository, including how it handles hostile or malformed PDFs and images,
the isolated child-process limits (timeout and memory), the symlink checks on escalation export, and
the offline guarantee of the optional OCR companion.

Out of scope: vulnerabilities in your own configuration or in the other software this project works
with (\`pdfjs-dist\`, \`tesseract.js\`, \`@napi-rs/canvas\`), and limits the README already documents as
known gaps (improving those is welcome as an ordinary issue or pull request).

## Supported versions

Only the latest commit on \`main\` is supported. No release has been published to npm.
