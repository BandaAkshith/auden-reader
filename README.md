# Auden

Auden is a browser-based reading room. Import PDF, EPUB, DOCX, or TXT files, find passages, save bookmarks and notes, and listen with on-device speech voices. A short built-in story lets you explore the reader before importing a file.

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

**Automatic** can start with an available device voice while Kokoro prepares. Kokoro joins at a batch boundary when its audio and word timings are ready. Selecting **Kokoro**, **Qwen**, or **Device speech** plays audio from that engine. Kokoro voice previews play a short, bundled sample immediately. The first Kokoro book playback downloads the approximately 92 MB quantized model from Hugging Face.

Tap a sentence or press **Listen** to begin. **Autoplay** is on by default and continues across paragraphs and pages. The player saves that position, can seek within the current Kokoro clip, and includes a sleep timer that can stop at the end of a chapter. PDF navigation uses the PDF's own bookmarks when available and recognizes printed contents pages even in older imports. Auden's light/dark switch applies across the library and reader.

## Device accounts and preferences

Auden offers a guest library plus optional browser-local accounts. Use **Log in** or **Create an account** to switch to a separate library and **Preferences** to configure reader and audiobook defaults. Existing browser libraries remain available as guest. To copy books from guest into an account, download a browser library ZIP as guest and restore it while signed in. Device accounts do not sync or encrypt the library. The website stores only a salted passphrase verifier for the account screen.

Open **Preferences → Profile** to choose one of the twelve zodiac signs or Ophiuchus. One selection sets the built-in avatar and matching constellation banner for the browser profile.

Tap a word to start there. Kokoro starts with a short generated opener and uses eight-sentence follow-up batches. Automatic can read the first six sentences in a device voice during synthesis. Qwen renders from the selected word in short clips that can contain several sentences, splitting exceptionally long sentences at word boundaries. Auden joins decoded clips on the audio clock. A book or chapter stop can shorten the final clip. An English Wav2Vec2 model aligns generated audio in the background. The first use downloads the approximately 95 MB alignment model. Device speech uses the browser's word timing events. Auden can jump directly to a timed word in the current or ready audio.

Choose **Deep Voice**, **Bass Voice**, or **Manly Voice** in Audio settings. A voice change leaves the currently playing and buffered audio intact and applies to newly generated batches. **Prepare Kokoro** loads its model before playback.

The Speed control defaults to 1.1× and goes up to 2×. Kokoro and Qwen change speed for the current audio and buffered clips while preserving pitch. Qwen shortens excess internal silence and corrects large pace differences between clips toward a common baseline. It applies that correction together with the selected speed, and word highlights follow the finished playback. All three Qwen profiles use the same −24 dBFS active-speech RMS target, with smoothed gain changes to keep phrases close in level.

Auden uses the same delivery settings for dialogue and prose. Qwen renders chapter headings and brief exclamations separately from nearby prose, then joins the audio in order. Kokoro still recognizes “chu chu” near train references and “tuk tuk” near door knocks. The original text stays visible in the reader. If Qwen returns silent audio or local word alignment detects a missing sentence, Auden checks or regenerates the passage before advancing.

## Qwen3-TTS on Apple Silicon

Qwen3-TTS is an optional local narrator with three male profiles and support for delivery instructions. Deep Voice is the default. Auden uses the 1.7B CustomVoice model through MLX-Audio. It runs without a paid API and book passages stay on your Mac. The model download is about 2.3 GB.

From the repository root on an Apple Silicon Mac with Python 3.12:

```sh
python3.12 -m venv .qwen-venv
.qwen-venv/bin/python -m pip install -r qwen/requirements.txt
npm ci --prefix pages
npm run build --prefix pages
.qwen-venv/bin/python qwen/serve.py
```

Keep the companion running while listening. The first start downloads the model and prints **Qwen3-TTS ready** when it can generate audio. In Auden, select **Qwen3-TTS (local)** in **Audio settings**, then use **Check Qwen connection** or **Listen**. Allow local network access if your browser asks. If the browser blocks the connection from GitHub Pages, use **Open local Auden** to open the same reader directly from the companion at `http://127.0.0.1:8776/`. The local reader has its own browser library. To bring over your books, export a library ZIP from the hosted reader, then restore it in the local reader.

The Qwen companion renders groups of utterances with native MLX batching and sends each finished clip as soon as it is available. It warms up the default voice at startup and holds a small in-memory cache for replay and nearby seeks. When the build includes the word model and ONNX Runtime is installed, the companion runs acoustic inference locally in parallel with Qwen; other setups can align in the browser. Total generation time depends on the Mac, the selected passage, and playback speed.

Kokoro and Qwen retry a failed clip at the same reading position. If generation repeatedly fails, Resume retries the affected passage with the selected engine.

For a PDF, **Listen** starts once about 30 seconds of Qwen audio is ready from the current position, or sooner if you reach the end. With autoplay, Auden starts preparing the next 30-second batches immediately, aims to stay up to two batches ahead, and releases older audio. The player shows how much audio is ready. A slow companion can still exhaust the buffer if it generates audio more slowly than you listen.

**Prepare full PDF audio** optionally saves the entire PDF in this browser with the selected Qwen voice and word timings. You can pause and resume preparation, including after reopening the document. Once preparation finishes, choose **Play saved audio**. The preparation controls show an approximate storage estimate for large books. Saved audio is specific to the selected voice and browser library, and is excluded from library backup ZIPs. The reader highlights the current sentence when it cannot confidently time a specific word.
