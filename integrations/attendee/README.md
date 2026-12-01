# Optional Attendee live-audio extension

`nesterai-live.patch` contains changes to the separately licensed Attendee fork.
The patch and derived Attendee code are under Elastic License 2.0, copyright
Attendee Labs, LLC; see [the license](../../licenses/ATTENDEE-LICENSE.txt). The
NesterAI MIT license does not relicense this extension. No Attendee server is
bundled, deployed or modified by guided setup.

From a compatible Attendee checkout, review and apply with:

```sh
git apply --check /path/to/intentpod/integrations/attendee/nesterai-live.patch
git apply /path/to/intentpod/integrations/attendee/nesterai-live.patch
ATTENDEE_SOURCE="$PWD" python3 -m unittest discover -s /path/to/intentpod/integrations/attendee/tests
```

Apply only if the context matches the fork. Deploy it through that installation's
own process. The patch cancels queued PCM and TTS generation, stops scheduled
browser audio or mutes Zoom, rejects stale output generations, and acknowledges a
scoped `nesterai.stop_audio` only after the playback managers and adapter confirm
stopping. Websocket URLs containing signed credentials are excluded from logs.

Configure Attendee's per-participant audio stream at the signed URL described in
[the V3 operator guide](../../docs/OPERATIONS.md). A stock server can supply
input, but cannot confirm this stop protocol: NesterAI reports `unknown` after
three seconds instead of claiming the remote audio stopped. Reconnection does
not constitute cancellation evidence.
