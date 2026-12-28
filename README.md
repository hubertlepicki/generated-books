# Generated Books

AI-assisted HTML book pages for read aloud and text reading, published at https://hubertlepicki.github.io/generated-books/

## Layout

- `index.html` lists all books.
- Each book lives in its own folder with an `index.html`, e.g. `rigveda/index.html`.
- `assets/reader.css` and `assets/reader.js` are the shared listening player (text-to-speech with seeking, speed and voice controls, and a remembered position).
- `.nojekyll` makes GitHub Pages serve the files as-is.

## Adding a book

1. Create a new folder with the book's `index.html` (self-contained, read-aloud friendly).
2. Include the shared listening player (see below).
3. Add an entry for it to the list in the root `index.html`.

## Listening player convention

Every book folder's `index.html` includes the shared player, using paths relative to the book folder:

```html
<link rel="stylesheet" href="../assets/reader.css">
<script defer src="../assets/reader.js"></script>
```

The player finds its reading units (headings, paragraphs, verse paragraphs in blockquotes, list items) in `<main>` if the page has one, otherwise in `<body>`. It adds its own control bar at the end of `<body>`, outside `<main>`. Mark anything that should not be read aloud with `data-reader-skip`. The saved position is stored in localStorage per book path.
