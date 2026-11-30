"""Loopback-only Qwen3 narration companion for Auden."""
import io
import json
import math
import os
import re
import select
import socket
import traceback
from concurrent.futures import CancelledError, ThreadPoolExecutor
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
alignment_executor = ThreadPoolExecutor(max_workers=1)
alignment_slots = BoundedSemaphore(3)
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
    return result


def load_alignment():
    import onnxruntime as ort

    model = DIST / 'word-model/onnx-community/wav2vec2-base-960h-ONNX/onnx/model_quantized.onnx'
    options = ort.SessionOptions()
    options.intra_op_num_threads = 3
    options.inter_op_num_threads = 1
    return ort.InferenceSession(str(model), options, providers=['CPUExecutionProvider'])


def alignment_logits(session, body):
    import numpy as np

    samples = np.frombuffer(body, dtype='<f4')
    if not np.isfinite(samples).all():
        raise ValueError('Invalid audio samples.')
    normalized = (samples - samples.mean()) / np.sqrt(samples.var() + 1e-7)
    logits = session.run(None, {'input_values': normalized[None, :]})[0]
    _, frames, width = logits.shape
    return pack('<II', frames, width) + logits.astype('<f4', copy=False).tobytes()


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


def model_pieces(model, texts, voices, instructions, temperature, limit, check_cancelled):
    if hasattr(model, 'create_tts_batch_session'):
        from mlx_audio.tts.continuous import TTSBatchItem, TTSBatchOptions

        session = model.create_tts_batch_session(TTSBatchOptions(
            temperature=temperature, max_tokens=limit, lang_code='english', max_batch_size=len(texts),
        ))
        session.add([TTSBatchItem(i, text, voices[i], instructions[i]) for i, text in enumerate(texts)])
        try:
            while not session.idle:
                check_cancelled()
                for event in session.step():
                    if event.error is not None:
                        raise event.error
                    if event.samples and event.audio is not None:
                        yield event.sequence_id, event.audio, event.token_count
        finally:
            if not session.idle:
                for index in range(len(texts)):
                    session.cancel(index)
    elif len(texts) > 1:
        for result in model.batch_generate(texts, voices=voices, instructs=instructions,
                                           lang_code='english', max_tokens=limit, temperature=temperature):
            check_cancelled()
            if result.samples:
                yield result.sequence_idx, result.audio, result.token_count
    else:
        for result in model.generate_custom_voice(text=texts[0], speaker=voices[0], language='english',
                                                  instruct=instructions[0], max_tokens=limit, temperature=temperature):
            check_cancelled()
            yield 0, result.audio, result.token_count


def render_piece(model, text, speaker, instruction, check_cancelled, depth=0):
    token_limit = token_budget(text)
    for temperature in (NARRATION_TEMPERATURE, 0.55):
        check_cancelled()
        pcm = bytearray()
        tokens = 0
        for _, audio, count in model_pieces(model, [text], [speaker], [instruction], temperature, token_limit, check_cancelled):
            tokens += count
            pcm.extend(pcm_bytes(audio))
        if pcm and 0 < tokens < token_limit:
            return pcm
    if depth < 2:
        midpoint = len(text) / 2
        breaks = [gap.start() for gap in re.finditer(r'\s+', text) if midpoint / 2 < gap.start() < midpoint * 1.5]
        if breaks:
            split = min(breaks, key=lambda index: abs(index - midpoint))
            return (render_piece(model, text[:split], speaker, instruction, check_cancelled, depth + 1)
                    + render_piece(model, text[split:].lstrip(), speaker, instruction, check_cancelled, depth + 1))
    raise RuntimeError('Qwen did not complete this narration clip within its length budget.')


def wave_bytes(pcm, sample_rate):
    buffer = io.BytesIO()
    with wave.open(buffer, 'wb') as output:
        output.setnchannels(1)
        output.setsampwidth(2)
        output.setframerate(sample_rate)
        output.writeframes(pcm)
    return buffer.getvalue()


def narrate_batch(model, items, voice, speed, check_cancelled=lambda: None, on_ready=None):
    # Only the model executor accesses this cache. A restart clears it.
    keys = [(voice, speed, text, direction) for text, direction in items]
    missing = {}
    ready = {}
    indices = {}
    for index, key in enumerate(keys):
        indices.setdefault(key, []).append(index)

    def deliver(key, audio):
        ready[key] = audio
        if on_ready:
            for index in indices[key]:
                on_ready(index, audio)

    for key in keys:
        if key in rendered_audio:
            rendered_audio.move_to_end(key)
            if key not in ready:
                deliver(key, rendered_audio[key])
        else:
            missing[key] = voice_instruction(voice, key[-1], speed)
    uncached = list(missing)
    for start in range(0, len(uncached), 3):
        check_cancelled()
        group = uncached[start:start + 3]
        results = set()
        def cache_and_deliver(key, pcm):
            audio = rendered_audio[key] = wave_bytes(pcm, model.sample_rate)
            if len(rendered_audio) > MAX_CACHED_UTTERANCES:
                rendered_audio.popitem(last=False)
            deliver(key, audio)
        if len(group) > 1 and hasattr(model, 'batch_generate'):
            limit = max(token_budget(key[-2]) for key in group)
            try:
                for index, audio, count in model_pieces(
                    model,
                    [key[-2] for key in group],
                    [missing[key][0] for key in group],
                    [missing[key][1] for key in group],
                    NARRATION_TEMPERATURE, limit, check_cancelled,
                ):
                    if 0 < count < limit:
                        key = group[index]
                        if key not in results:
                            cache_and_deliver(key, pcm_bytes(audio))
                            results.add(key)
            except CancelledError:
                raise
            except Exception as error:
                print(f'Qwen batched inference fell back to individual clips ({type(error).__name__}).', flush=True)
        for key in group:
            if key not in results:
                cache_and_deliver(key, render_piece(model, key[-2], *missing[key], check_cancelled))
    return [ready[key] for key in keys]


def load_and_warm():
    model = load()
    try:
        narrate_batch(model, [('The reading room is ready.', 'plain')], 'Deep Voice', 1)
    except Exception:
        print('Qwen3-TTS warm-up could not finish.', flush=True)
    print('Qwen3-TTS ready.', flush=True)
    return model


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(DIST), **kwargs)

    def log_message(self, *_):
        pass

    def allowed(self):
        return (self.headers.get('Host') == ADDRESS
                and self.headers.get('Origin') in ORIGINS)

    def check_cancelled(self):
        # Browsers close an abandoned render fetch when the reader jumps.
        try:
            readable, _, _ = select.select([self.connection], [], [], 0)
            if readable and not self.connection.recv(1, socket.MSG_PEEK):
                raise CancelledError()
        except OSError as error:
            raise CancelledError() from error

    def local_health(self):
        return self.headers.get('Host') == ADDRESS and self.headers.get('Origin') is None

    def response_headers(self, status, content_type, content_length=None):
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
        if content_length is not None:
            self.send_header('Content-Length', str(content_length))
        self.end_headers()

    def respond(self, status, body=b'', content_type='application/json'):
        self.response_headers(status, content_type, len(body))
        self.wfile.write(body)

    def message(self, status, **data):
        self.respond(status, json.dumps(data).encode())

    def do_OPTIONS(self):
        self.respond(204 if self.allowed() and self.path in ('/v1/health', '/v1/narrate', '/v1/narrate-batch', '/v1/narrate-stream', '/v1/align') else 403)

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
            alignment = getattr(self.server, 'alignment', None)
            alignment_ready = alignment is not None and alignment.done() and alignment.exception() is None
            self.message(200, state='ready' if self.server.model.done() else 'loading', batch=True, stream=True, alignment=alignment_ready)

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
        if self.path == '/v1/align':
            self.post_alignment()
            return
        if self.path not in ('/v1/narrate', '/v1/narrate-batch', '/v1/narrate-stream'):
            self.message(404, error='Unknown route.')
            return
        try:
            size = int(self.headers.get('Content-Length', '0'))
            stream = self.path == '/v1/narrate-stream'
            batch = self.path != '/v1/narrate'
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
        started = False
        def send_wave(index, audio):
            nonlocal started
            self.check_cancelled()
            try:
                if not started:
                    self.response_headers(200, 'application/octet-stream')
                    started = True
                self.wfile.write(pack('<II', index, len(audio)) + audio)
                self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError) as error:
                raise CancelledError() from error
        try:
            model = self.server.model.result()
            clips = executor.submit(narrate_batch, model, utterances, voice, speed, self.check_cancelled,
                                    send_wave if stream else None).result()
        except CancelledError:
            return
        except Exception as error:
            print(f'Qwen narration failed ({type(error).__name__}).', flush=True)
            if not started:
                self.message(503, error='Qwen could not render this clip.')
            return
        finally:
            slots.release()
        try:
            if stream:
                return
            if batch:
                self.respond(200, b''.join(pack('<I', len(clip)) + clip for clip in clips), 'application/octet-stream')
            else:
                self.respond(200, clips[0], 'audio/wav')
        except (BrokenPipeError, ConnectionResetError):
            pass

    def post_alignment(self):
        try:
            size = int(self.headers.get('Content-Length', '0'))
            if not 1600 <= size <= 48 * 16000 * 4 or size % 4 or self.headers.get_content_type() != 'application/octet-stream':
                raise ValueError()
            body = self.rfile.read(size)
            if len(body) != size:
                return
        except (ValueError, OSError):
            self.message(400, error='Invalid alignment audio.')
            return
        alignment = getattr(self.server, 'alignment', None)
        if alignment is None or not alignment.done() or alignment.exception() is not None:
            self.message(503, error='Local word alignment is unavailable.')
            return
        if not alignment_slots.acquire(blocking=False):
            self.message(429, error='Local word alignment is busy.')
            return
        try:
            def align():
                self.check_cancelled()
                return alignment_logits(alignment.result(), body)
            logits = alignment_executor.submit(align).result()
            self.respond(200, logits, 'application/octet-stream')
        except (CancelledError, BrokenPipeError, ConnectionResetError):
            pass
        except Exception:
            self.message(503, error='Local word alignment failed.')
        finally:
            alignment_slots.release()

    def setup(self):
        super().setup()
        self.connection.settimeout(8)


if __name__ == '__main__':
    workspace = Path(__file__).resolve().parent.parent
    os.environ.setdefault('HF_HOME', str(workspace / '.qwen-cache'))
    os.environ.setdefault('HF_HUB_DISABLE_TELEMETRY', '1')
    os.environ.setdefault('HF_HUB_DISABLE_IMPLICIT_TOKEN', '1')
    with ThreadingHTTPServer((HOST, PORT), Handler) as server:
        server.model = executor.submit(load_and_warm)
        server.alignment = alignment_executor.submit(load_alignment)
        print(f'Auden Qwen listening on http://{HOST}:{PORT}', flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass
