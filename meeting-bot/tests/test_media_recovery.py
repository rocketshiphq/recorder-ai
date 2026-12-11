import array
import io
import json
import shutil
import subprocess
import time
from contextlib import redirect_stdout
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import MagicMock, patch
import wave

import worker


class MediaRecoveryTests(unittest.TestCase):
    def test_transient_failure_reaps_partial_startup_and_retries_once(self):
        first, second = MagicMock(), MagicMock()

        def attempt(processes, _):
            processes.append(first if not processes_created else second)
            processes_created.extend(processes)
            if processes == [first]:
                raise worker.MediaStartupError('output_sink', 'nonzero_exit', 1)

        processes_created = []
        logs = io.StringIO()
        with patch.object(worker, 'start_media_attempt', side_effect=attempt) as start, \
                patch.object(worker, 'stop_process') as stop, redirect_stdout(logs):
            self.assertEqual(worker.start_media({'execution_id': 'synthetic'}), [second])
        self.assertEqual(start.call_count, 2)
        stop.assert_called_once_with(first, timeout=2)
        self.assertEqual(json.loads(logs.getvalue()), {
            'execution_id': 'synthetic', 'status': 'media_start_attempt_failed',
            'attempt': 1, 'step': 'output_sink', 'reason': 'nonzero_exit', 'exit_code': 1,
        })

    def test_retry_stops_at_capture_deadline(self):
        failure = worker.MediaStartupError('pulse_ready', 'timeout')
        with patch.object(worker, 'capture_remaining',
                          side_effect=[1, RuntimeError('capture_deadline_expired')]), \
                patch.object(worker, 'start_media_attempt', side_effect=failure) as start, \
                redirect_stdout(io.StringIO()):
            with self.assertRaisesRegex(RuntimeError, '^capture_deadline_expired$'):
                worker.start_media({'execution_id': 'synthetic'})
        start.assert_called_once()

    def test_recording_progress_detects_missing_and_stalled_audio(self):
        with TemporaryDirectory() as directory, patch.object(worker.time, 'monotonic') as clock:
            clock.return_value = 0
            root = Path(directory)
            progress = worker.RecordingProgress(root)
            self.assertEqual([path.name for path in progress.files], ['system-audio.wav'])
            audio, = progress.files
            self.assertFalse(progress.sample())
            audio.write_bytes(bytes(5000))
            self.assertTrue(progress.sample())  # WAV data grows even during silence.
            audio.write_bytes(bytes(6000))
            progress.sample()
            clock.return_value = 19
            audio.write_bytes(bytes(7000))
            progress.ensure_growing()
            clock.return_value = 39
            with self.assertRaisesRegex(RuntimeError, '^media_stalled$'):
                progress.ensure_growing()

    def test_recording_command_has_no_video_input_or_output(self):
        with TemporaryDirectory() as directory:
            command = worker.recording_command(Path(directory))
        self.assertIn('reel_output.monitor', command)
        self.assertTrue(command[-1].endswith('/system-audio.wav'))
        self.assertNotIn('x11grab', command)
        self.assertFalse(any(value.endswith('.mp4') for value in command))
        self.assertIn('-thread_queue_size', command)
        self.assertEqual(command.count('-i'), 1)

    @unittest.skipUnless(shutil.which('ffmpeg') and shutil.which('ffprobe'), 'requires FFmpeg and ffprobe')
    def test_synthetic_live_audio_stream_has_no_video_track(self):
        with TemporaryDirectory() as directory:
            audio = Path(directory) / 'system-audio.wav'
            command = worker.recording_command(Path(directory), input_format='lavfi',
                                               input_name='sine=frequency=440:sample_rate=48000')
            # Keep the synthetic source at real-time speed. Without this input
            # option FFmpeg writes over 100 MB in 1.5 seconds on a fast machine.
            command.insert(command.index('-i'), '-re')
            # The deployed Ubuntu FFmpeg accepts this input option. Homebrew
            # FFmpeg 9.1 moved it to the muxer, and lavfi needs no input queue.
            queue_index = command.index('-thread_queue_size')
            del command[queue_index:queue_index + 2]
            process = subprocess.Popen(command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            try:
                time.sleep(1.5)
                self.assertIsNone(process.poll(), 'FFmpeg should keep streaming synthetic audio')
            finally:
                worker.stop_process(process)
            probe = subprocess.run([shutil.which('ffprobe'), '-v', 'error', '-show_entries',
                                    'stream=codec_type,codec_name,sample_rate,channels', '-of', 'json', str(audio)],
                                   check=True, capture_output=True, text=True, timeout=15)
            streams = json.loads(probe.stdout)['streams']
            self.assertEqual(streams, [{'codec_name': 'pcm_s16le', 'codec_type': 'audio',
                                       'sample_rate': '16000', 'channels': 1}])
            with wave.open(str(audio), 'rb') as recorded:
                samples = array.array('h', recorded.readframes(16000))
            rms = (sum(sample * sample for sample in samples) / max(1, len(samples))) ** 0.5
            self.assertGreater(rms, 100, 'The synthetic audio should be audible in the captured WAV')
