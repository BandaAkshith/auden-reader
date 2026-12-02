# Auden

Auden is a browser-based reading room. Import PDF, EPUB, DOCX, or TXT files, find passages, save bookmarks and notes, and listen with Kokoro voices. A short built-in story lets you explore the reader before importing a file.

## Run locally

Use Node.js 24, then run:

```sh
npm ci --prefix pages
npm run dev --prefix pages
```

Run `npm run build --prefix pages` to type-check and build the production site. The GitHub Actions workflow publishes `pages/dist` to GitHub Pages when changes land on `main`.

## Where the library lives

Imported text, PDF originals, notes, bookmarks, and progress live in this browser's IndexedDB storage for the site. Use the reading-history and annotation exports to keep copies of that information. Clearing site data removes the browser library.

PDF imports require an extractable text layer. EPUB imports support text in standard EPUB XHTML chapters. Narration uses voices the browser identifies as on-device, so voice availability varies by platform. The existing FastAPI and Kokoro edition runs separately.

## Reading tools and backups

The reader offers a bound single page, a facing-page spread, and a continuous view with up to 40 passages per section. Auden detects common chapter titles and uses heading structure from EPUB and DOCX where available. Display and narration preferences are remembered on the device. Word highlighting depends on the device voice reporting speech boundaries.

For an imported PDF with its original file saved, **Extract PDF illustrations** adds embedded images to the reading view. Auden places them with their source pages and keeps them out of the speech transcript. In continuous scroll, illustrations appear among the passages.

Reading insights measure time while the reader is visible, with a weekly summary and CSV export. A library backup ZIP includes extracted document text, original PDFs, saved positions, bookmarks, and notes. Restoring a browser backup adds missing document IDs and leaves existing documents in place. The desktop FastAPI account backup is a separate format.

## Audiobook player

Auden uses Kokoro for narration. Voice previews use bundled samples. The first Kokoro book playback downloads the approximately 92 MB quantized model.

Tap a sentence or press **Listen** to begin. **Autoplay** is on by default and continues across paragraphs and pages. The player saves that position, can seek within the current Kokoro clip, and includes a sleep timer that can stop at the end of a chapter. PDF navigation uses the PDF's own bookmarks when available and recognizes printed contents pages even in older imports. Auden's light/dark switch applies across the library and reader.

## Device accounts and preferences

Auden offers a guest library plus optional browser-local accounts. Use **Log in** or **Create an account** to switch to a separate library and **Preferences** to configure reader and audiobook defaults. Existing browser libraries remain available as guest. To copy books from guest into an account, download a browser library ZIP as guest and restore it while signed in. Device accounts do not sync or encrypt the library. The website stores only a salted passphrase verifier for the account screen.

Open **Preferences → Profile** to choose one of the twelve zodiac signs or Ophiuchus. One selection sets the built-in avatar and matching constellation banner for the browser profile.

Tap a word to start there. Kokoro prepares about 35 seconds of audio before starting autoplay, or the remaining text if it ends sooner. It keeps generating ahead while you listen and schedules decoded clips on the audio clock. If synthesis falls behind, Auden builds a larger reserve and resumes automatically at the next clip. An English Wav2Vec2 model aligns words in the background. The alignment model is approximately 95 MB.

Choose **Deep Voice**, **Bass Voice**, or **Manly Voice** in Audio settings. A voice change leaves the currently playing and buffered audio intact and applies to newly generated batches. **Prepare Kokoro** loads its model before playback.

The Speed control defaults to 1.1× and goes up to 2×. Kokoro changes speed for the current clip and buffered audio while preserving pitch.

Kokoro uses the same delivery settings for dialogue and prose. The original text stays visible in the reader.
