# Partitura

Sheet music that follows your playing, and practice reports built from what you actually played.

Connect a digital piano to a phone, tablet or e-reader. The app shows a few measures at a time, keeps its place through wrong notes, hesitations, restarts and one-hand practice, and records every session. Afterwards it reports tempo, trouble spots, wrong notes that keep coming back, and progress over time.

It is a web app for Chrome on Android (and Chrome on a computer). Safari on iPhone and iPad cannot talk to MIDI keyboards; there, and on an acoustic piano, it can follow by listening through the microphone instead.

## Using it

1. Open the app in Chrome and connect the keyboard with a USB cable from its "USB to Host" port. Tap **Connect keyboard** and allow access. **Settings** has a connection check: press a key and its name appears.
2. Open a piece from the **Library** and play. Start anywhere. The line you are on is marked at the left edge, and when you move to the next line the one you finished is replaced by the line after, so the music you are reading never moves.
3. When you stop for a moment, wrong notes turn red and missed notes amber on the score.
4. Tap a line, swipe, or use a page-turn pedal (arrow or page keys) to move by hand. The follower looks for you wherever you turn to.
5. Everything you play is recorded, with or without a sheet open. A session closes after three minutes of silence, or from the **⋯** menu. **Sessions** lists them, recognises which piece each stretch was, and opens the report.

### Without MIDI: the microphone

**Settings → Microphone**, or the **⋯** menu of an open sheet, switches on listening. Put the device on the music stand. The app hears which keys are struck and follows the score the same way.

Listening is less exact than MIDI. Roughly one struck note in three goes unheard, mostly inside chords, and a note's overtones are often heard as extra notes an octave or more above it. The follower is set up to expect both, so following and page turning hold up, but single wrong or missed notes cannot be trusted. Microphone sessions are recorded and reported like any other, marked as approximate, without marks on the score.

Add your own scores from the Library as MusicXML (`.musicxml`, `.xml`, `.mxl`) or MEI files.

## Built-in pieces

| Piece | Notes |
|---|---|
| Bach, Prelude in C major, BWV 846 | |
| Beethoven, Sonata No. 14 “Moonlight”, Op. 27 No. 2 | A folder with all three movements |
| Brahms, Intermezzo in A major, Op. 118 No. 2 | |
| Chopin, Grande valse brillante, Op. 18 | First edition (Breitkopf & Härtel) |
| Chopin, Nocturne in E-flat major, Op. 9 No. 2 | First edition (Kistner) |
| Chopin, Prelude in E minor, Op. 28 No. 4 | First edition (Breitkopf & Härtel) |
| Chopin, Prelude in A major, Op. 28 No. 7 | First edition (Breitkopf & Härtel) |
| Hanon, The Virtuoso Pianist, Part I | A folder with exercises 1 to 20, with the original fingering. Pick any of the twelve major keys at the top of the folder |

The Hanon exercises are generated from their scale-step patterns, so another key is an exact transposition. Each key is its own entry for recordings and progress.

The **Demo** button plays a simulated pianist through the open piece (cleanly, with mistakes and restarts, or one hand alone) so you can see the following without a keyboard.

The **⋯** menu and Settings have: note size, smooth scrolling instead of line replacement, the position tint, the marks, and an e-ink mode (black and white, no animation).

## What the reports measure

| Report | What it shows |
|---|---|
| Tempo | Tempo per measure for each run through the music, against the marked tempo; whether you slow down where the music is denser |
| Timing unevenness | Typical timing error per note once tempo changes are removed |
| Trouble map | Wrong or missed notes per measure. Small samples are pulled toward the piece average, and a measure is only called a trouble spot when it is worse beyond doubt |
| Same wrong note each time | A note played wrong the same way repeatedly: a misreading or a mistake in the score. You can mark the score as wrong |
| Hands and touch | Which hands played, how together they land, loudness per hand, legato or detached |
| Progress (per piece) | Error rate over sessions with its plausible range, tempo over time, trouble spots pooled over all sessions, and the tempo up to which each measure stays clean |
| What to practise | A brief of the findings, with the notes of the trouble measures, to hand to Claude for suggestions. The reply is kept with the piece |

## How it works

Three kinds of data are kept apart:

- **Facts**: the notes exactly as played (a standard MIDI file per session), and which sheet was on screen.
- **Decisions you make**: which piece a stretch is when you set it by hand, corrections to a score, advice you kept.
- **Everything derived**: which stretch is which piece, the note-by-note alignment, all statistics. These can always be rebuilt from the facts, and are when the analysis improves.

The follower (`src/core/follower.ts`) keeps many hypotheses about where you are. Each played note is explained by each hypothesis as a correct note, a wrong note, an extra note or a late one, or by moving on, following a repeat, jumping (a restart), or giving up for a while. Every hypothesis carries its own tempo estimate and its own idea of which hands are playing. The cheapest explanation is the current position, and the cheapest explanation of the whole recording is the hindsight alignment the reports use.

| Folder | Contents |
|---|---|
| `src/core` | Follower, analysis, statistics, piece identification, the note detector for audio, MIDI files, the simulated pianist. No browser code; runs in tests |
| `src/app` | The interface, keyboard input, recording, local storage, cloud sync |
| `scripts` | The measurement harness and checks |
| `supabase` | Cloud tables and the advice function |
| `library` | Sources of the built-in pieces and their catalogue. `npm run library` prepares them into `public/library` (done automatically by `dev` and `build`) |

Scores are read and drawn with [Verovio](https://www.verovio.org).

## How well it follows

Measured on simulated practice of four test pieces (Bach, Clementi, Joplin, Schumann) (190,900 notes across clean, expressive, typical, rough, fast, slow and one-hand playing; `npm run harness`):

| Measure | Result |
|---|---|
| Notes where the live position is in the right measure | 96.4% |
| Notes attributed to the right score note in hindsight | 98.1% |
| Wrong or extra notes flagged: precision / recall | 95.4% / 94.1% |
| Notes needed to find the place after a restart (median / 90th percentile) | 0 / 6 |
| Time per note | 0.1 ms |

Clean and expressive playing is followed note for note. The weak case is very rough playing of a piece whose sections recur note for note: after a restart the follower can settle on the identical passage elsewhere. It prefers the nearest one, and turning to the right line by hand corrects it.

These numbers come from a simulator, not from real pianists. Recordings of real practice are the next thing to test against.

Through the microphone, measured on the same kind of simulated practice rendered as audio with a sampled piano, half of it filtered and with noise added to resemble a phone microphone (`npm run mic-harness`, which needs FluidSynth and a piano soundfont):

| Measure | Result |
|---|---|
| Heard notes placed in the right measure | 90% (78% to 97% depending on the piece) |
| Struck notes that are heard | 43% to 71% |
| Heard notes that were really struck | 33% to 58% |

A real room, a real phone and an acoustic piano have not been tried yet.

## Development

```bash
npm install
npm run dev        # local server
npm test           # unit tests
npm run build      # production build into dist/
npm run e2e        # browser test with a stand-in MIDI keyboard (needs Playwright and a build)
npm run harness    # follower measurements
npm run mic-harness  # the same through rendered audio (needs FluidSynth)
```

Pushing to `main` runs the tests, builds, and publishes with GitHub Pages. Pages has to be switched on once: repository **Settings → Pages → Build and deployment → Source: GitHub Actions**.

## Cloud backup (optional)

The app works fully on one device with no account. With your own [Supabase](https://supabase.com) project it also backs up recordings, shares them between your devices, and can ask Claude for advice with one tap.

1. Create a Supabase project.
2. In its SQL editor, run `supabase/schema.sql`.
3. In the app, open **Settings → Cloud backup**, enter the project address and the publishable (anon) key, then create an account and sign in.
4. For one-tap advice, deploy the function and give it an Anthropic API key:
   ```bash
   supabase functions deploy advice
   supabase secrets set ANTHROPIC_API_KEY=...
   ```
   The function uses Claude Opus 5.6, which needs 30-day data retention on the API account.

Every row belongs to the signed-in user; nobody else can read or change it. The sync logic is checked against a real Postgres with these tables and rules (`supabase/local-test.sh`, then `npx tsx scripts/sync-check.ts`). Sign-in against a live Supabase project and the advice function have not been run yet.

## Not built yet

- Reading PDF scores (recognition plus repair as a server job).
- Hanon Parts II and III (exercises 21 to 60), and minor keys.
- Changing the key of pieces other than the Hanon exercises.
- Following and page turns from one of your own takes when there is no machine-readable score.
- Fingering hints and other annotations on the score.
- Using a phone as the keyboard connection for a separate display.
- Learning where you tend to restart.
- Keeping the audio of microphone sessions, so they can be analysed again when the listening improves.

## Credits

The built-in scores are public-domain works. Their encodings come from several open collections, each credited in `NOTICE.md`.
