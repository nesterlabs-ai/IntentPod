"""Optional fork checks; no Django service or external audio provider is used."""
import importlib.util
import os
from pathlib import Path
import sys
import threading
import types
import unittest
from unittest.mock import patch

SOURCE = Path(os.environ.get('ATTENDEE_SOURCE', Path(__file__).resolve().parents[3] / 'attendee'))

@unittest.skipUnless((SOURCE / 'bots/bot_controller/audio_output_manager.py').exists(), 'Set ATTENDEE_SOURCE to the compatible fork checkout')
class AudioInterruptionTests(unittest.TestCase):
    def test_cancel_during_generation_cannot_restart_playback(self):
        started, proceed = threading.Event(), threading.Event()
        speech = types.ModuleType('nesterai_audio_fixture.text_to_speech')
        def generate(**_kwargs):
            started.set()
            self.assertTrue(proceed.wait(3))
            return b'old-audio', 1000
        speech.generate_audio_from_text = generate
        utils = types.ModuleType('bots.utils')
        utils.mp3_to_pcm = lambda value, **_kwargs: value
        package = types.ModuleType('nesterai_audio_fixture')
        package.__path__ = []
        spec = importlib.util.spec_from_file_location('nesterai_audio_fixture.audio_output_manager', SOURCE / 'bots/bot_controller/audio_output_manager.py')
        module = importlib.util.module_from_spec(spec)
        with patch.dict(sys.modules, {'nesterai_audio_fixture': package, 'nesterai_audio_fixture.text_to_speech': speech, 'bots.utils': utils}):
            spec.loader.exec_module(module)
        played = []
        manager = module.AudioOutputManager(lambda _request: None, lambda **audio: played.append(audio), 0)
        request = types.SimpleNamespace(media_blob=None, text_to_speak='Old answer', text_to_speech_settings={}, bot=object())
        worker = threading.Thread(target=manager.start_playing_audio_media_request, args=(request,))
        worker.start()
        self.assertTrue(started.wait(3))
        manager.clear_currently_playing_audio_media_request()
        proceed.set()
        worker.join(3)
        self.assertFalse(worker.is_alive())
        self.assertIsNone(manager.currently_playing_audio_media_request)
        self.assertEqual(played, [])

if __name__ == '__main__':
    unittest.main()
