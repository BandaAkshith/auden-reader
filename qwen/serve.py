"""Loopback-only Qwen3 narration companion for Auden."""
import io
import json
import math
import os
import re
import traceback
from concurrent.futures import ThreadPoolExecutor
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import BoundedSemaphore
import wave
from collections import OrderedDict
from struct import pack

PORT = 8776
HOST = '127.0.0.1'
ADDRESS = f'{HOST}:{PORT}'
DIST = Path(__file__).resolve().parent.parent / 'pages' / 'dist'
ORIGINS = {
    'https://bandaakshith.github.io',
    f'http://{ADDRESS}',
    *(f'http://{host}:{port}' for host in ('127.0.0.1', 'localhost') for port in (5173, 4176, 4177)),
}
MODEL = 'mlx-community/Qwen3-TTS-12Hz-1.7B-CustomVoice-4bit'
VOICE_PROFILES = {
    'Deep Voice': ('Ryan', 'Use your natural lower register.'),
    'Bass Voice': ('Uncle_Fu', 'Use your natural warm bass tone.'),
    'Manly Voice': ('Aiden', 'Use your natural mature speaking voice.'),
}
DIRECTIONS = {
    'plain': '',
    'quiet': 'Soften only the quoted words slightly, keeping them clear.',
    'emphatic': 'Give only the quoted words a little extra emphasis at the same volume.',
    'sad': 'Soften only the quoted words with a touch of warmth.',
    'train': 'Give the opening choo-choo a brief train-like rhythm, then continue in the same speaking voice.',
    'knock': 'Speak the opening sound as two short, light taps, then continue in the same speaking voice.',
}
NARRATION_TEMPERATURE = 0.4
executor = ThreadPoolExecutor(max_workers=1)
slots = BoundedSemaphore(2)
rendered_audio = OrderedDict()
MAX_CACHED_UTTERANCES = 24


def load():
    from mlx_audio.tts.utils import load_model

    print('Loading Qwen3-TTS. The first run downloads the model weights.', flush=True)
    try:
        result = load_model(os.environ.get('AUDEN_QWEN_MODEL', MODEL))
    except Exception:
        traceback.print_exc()
        raise
    print('Qwen3-TTS ready.', flush=True)
    return result


def voice_instruction(voice, direction, speed):
    speaker, profile = VOICE_PROFILES[voice]
    baseline = ('Read English prose in a clear, conversational audiobook voice. '
                'Keep an even pace, tone and volume, with light emphasis and short, natural pauses.')
    instruction = ' '.join(part for part in (baseline, profile, DIRECTIONS[direction]) if part)
    if speed < 0.95:
        instruction += ' Read at a relaxed pace.'
    elif speed > 1.05:
        instruction += ' Read at a brisk pace while staying clear.'
    return speaker, instruction


def token_budget(text):
    estimated_words = max(len(text.split()), len(text) / 6)
    return min(600, math.ceil(12.5 * (7 + estimated_words / 1.55)))


def pcm_bytes(audio):
    import numpy as np

    samples = np.asarray(audio, dtype=np.float32).reshape(-1)
    return (np.clip(samples, -1, 1) * 32767).astype('<i2').tobytes()


def render_piece(model, text, speaker, instruction, depth=0):
    token_limit = token_budget(text)
    for temperature in (NARRATION_TEMPERATURE, 0.55):
        pcm = bytearray()
        tokens = 0
        for result in model.generate_custom_voice(
            text=text, speaker=speaker, language='english', instruct=instruction,
            max_tokens=token_limit, temperature=temperature,
        ):
            tokens += result.token_count
            pcm.extend(pcm_bytes(result.audio))
        if pcm and 0 < tokens < token_limit:
            return pcm
    if depth < 2:
        midpoint = len(text) / 2
        breaks = [gap.start() for gap in re.finditer(r'\s+', text) if midpoint / 2 < gap.start() < midpoint * 1.5]
        if breaks:
            split = min(breaks, key=lambda index: abs(index - midpoint))
            return (render_piece(model, text[:split], speaker, instruction, depth + 1)
                    + render_piece(model, text[split:].lstrip(), speaker, instruction, depth + 1))
    raise RuntimeError('Qwen did not complete this narration clip within its length budget.')


def wave_bytes(pcm, sample_rate):
    buffer = io.BytesIO()
    with wave.open(buffer, 'wb') as output:
        output.setnchannels(1)
        output.setsampwidth(2)
        output.setframerate(sample_rate)
        output.writeframes(pcm)
    return buffer.getvalue()


def narrate_batch(model, items, voice, speed):
    # Only the model executor accesses this cache. A restart clears it.
    keys = [(voice, speed, text, direction) for text, direction in items]
    missing = {}
    ready = {}
    for key in keys:
        if key in rendered_audio:
            rendered_audio.move_to_end(key)
            ready[key] = rendered_audio[key]
        else:
            missing[key] = voice_instruction(voice, key[-1], speed)
    uncached = list(missing)
    for start in range(0, len(uncached), 3):
        group = uncached[start:start + 3]
        results = {}
        if len(group) > 1 and hasattr(model, 'batch_generate'):
            limit = max(token_budget(key[-2]) for key in group)
            try:
                for result in model.batch_generate(
                    [key[-2] for key in group],
                    voices=[missing[key][0] for key in group],
                    instructs=[missing[key][1] for key in group],
                    lang_code='english', max_tokens=limit, temperature=NARRATION_TEMPERATURE,
                ):
                    if result.samples and 0 < result.token_count < limit:
                        results[group[result.sequence_idx]] = pcm_bytes(result.audio)
            except Exception as error:
                print(f'Qwen batched inference fell back to individual clips ({type(error).__name__}).', flush=True)
        for key in group:
            pcm = results.get(key) or render_piece(model, key[-2], *missing[key])
            ready[key] = rendered_audio[key] = wave_bytes(pcm, model.sample_rate)
            if len(rendered_audio) > MAX_CACHED_UTTERANCES:
                rendered_audio.popitem(last=False)
    return [ready[key] for key in keys]


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(DIST), **kwargs)

    def log_message(self, *_):
        pass

    def allowed(self):
        return (self.headers.get('Host') == ADDRESS
                and self.headers.get('Origin') in ORIGINS)

    def local_health(self):
        return self.headers.get('Host') == ADDRESS and self.headers.get('Origin') is None

    def respond(self, status, body=b'', content_type='application/json'):
        self.send_response(status)
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Vary', 'Origin')
        if self.allowed():
            self.send_header('Access-Control-Allow-Origin', self.headers['Origin'])
            self.send_header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
            self.send_header('Access-Control-Allow-Headers', 'Content-Type')
            if self.headers.get('Access-Control-Request-Private-Network') == 'true':
                self.send_header('Access-Control-Allow-Private-Network', 'true')
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def message(self, status, **data):
        self.respond(status, json.dumps(data).encode())

    def do_OPTIONS(self):
        self.respond(204 if self.allowed() and self.path in ('/v1/health', '/v1/narrate', '/v1/narrate-batch') else 403)

    def do_GET(self):
        if not self.path.startswith('/v1/'):
            super().do_GET()
            return
        if not (self.allowed() or self.local_health()):
            self.message(403, error='This origin cannot connect to Auden Qwen.')
        elif self.path != '/v1/health':
            self.message(404, error='Unknown route.')
        elif self.server.model.done() and self.server.model.exception():
            self.message(503, state='error', error='Qwen could not initialize. Check the companion terminal.')
        else:
            self.message(200, state='ready' if self.server.model.done() else 'loading', batch=True)

    def send_head(self):
        if self.headers.get('Host') != ADDRESS:
            self.send_error(403)
            return None
        path = self.path.partition('?')[0]
        if path == '/':
            self.path = '/index.html'
        file = Path(self.translate_path(self.path)).resolve()
        if not file.is_relative_to(DIST.resolve()) or not file.is_file():
            self.send_error(404, 'Build Auden with npm run build --prefix pages to serve the local reader.')
            return None
        return super().send_head()

    def do_POST(self):
        if not self.allowed():
            self.message(403, error='This origin cannot connect to Auden Qwen.')
            return
        if self.path not in ('/v1/narrate', '/v1/narrate-batch'):
            self.message(404, error='Unknown route.')
            return
        try:
            size = int(self.headers.get('Content-Length', '0'))
            batch = self.path == '/v1/narrate-batch'
            if not 0 < size <= (32768 if batch else 4096) or self.headers.get_content_type() != 'application/json':
                raise ValueError()
            payload = json.loads(self.rfile.read(size))
            voice, speed = payload['voice'], payload['speed']
            items = payload['items'] if batch else [payload]
            if (not isinstance(voice, str) or voice not in VOICE_PROFILES
                    or not isinstance(items, list) or not 1 <= len(items) <= 12
                    or type(speed) not in (int, float) or not 0.75 <= speed <= 2):
                raise ValueError()
            utterances = []
            for item in items:
                text, direction = item['text'], item['direction']
                if (not isinstance(text, str) or not 0 < len(text.strip()) <= 420
                        or not isinstance(direction, str) or direction not in DIRECTIONS):
                    raise ValueError()
                utterances.append((text.strip(), direction))
        except (TypeError, ValueError, KeyError, UnicodeError):
            self.message(400, error='Invalid narration request.')
            return
        if not self.server.model.done():
            self.message(503, error='Qwen is still loading on this Mac.')
            return
        if not slots.acquire(blocking=False):
            self.message(429, error='Qwen is busy. Try again in a moment.')
            return
        try:
            model = self.server.model.result()
            clips = executor.submit(narrate_batch, model, utterances, voice, speed).result()
        except Exception as error:
            print(f'Qwen narration failed ({type(error).__name__}).', flush=True)
            self.message(503, error='Qwen could not render this clip.')
            return
        finally:
            slots.release()
        try:
            if batch:
                self.respond(200, b''.join(pack('<I', len(clip)) + clip for clip in clips), 'application/octet-stream')
            else:
                self.respond(200, clips[0], 'audio/wav')
        except (BrokenPipeError, ConnectionResetError):
            pass

    def setup(self):
        super().setup()
        self.connection.settimeout(8)


if __name__ == '__main__':
    workspace = Path(__file__).resolve().parent.parent
    os.environ.setdefault('HF_HOME', str(workspace / '.qwen-cache'))
    os.environ.setdefault('HF_HUB_DISABLE_TELEMETRY', '1')
    os.environ.setdefault('HF_HUB_DISABLE_IMPLICIT_TOKEN', '1')
    with ThreadingHTTPServer((HOST, PORT), Handler) as server:
        server.model = executor.submit(load)
        print(f'Auden Qwen listening on http://{HOST}:{PORT}', flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
