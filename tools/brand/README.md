# Interface branding

The setup guide and member portal share the IntentPod wordmark, palette and self-hosted fonts: Instrument Sans for text and headings, IBM Plex Mono for labels, code and commands. Both apps use the family, size, weight and line-height tokens in `public/theme.css`. Use the caption size for metadata, the body size for reading and controls, and the heading sizes for cards, sections and pages. Use the code family for code, commands and structured technical output.

Use quartz and alabaster surfaces, onyx text, racing red accents, fine borders,
and restrained corners. Keep semantic success, warning and error colors separate
from navigation and branding. Maintain visible keyboard focus and readable
contrast when extending either interface.

`assets.mjs` serves only explicitly listed files. Both servers call it after
their existing host and origin checks. Assets require no session and make no
external network requests. Include this directory when packaging either the
platform runtime or member container.

The IntentPod wordmark and favicon are original project assets. The [Instrument Sans license](public/Instrument-Sans-OFL.txt) and [IBM Plex Mono license](public/IBM-Plex-Mono-OFL.txt) cover the current interface fonts. The legacy [DM Sans license](public/DM-Sans-OFL.txt), [Inter license](public/Inter-OFL.txt) and [legacy Plus Jakarta Sans license](public/OFL.txt) are bundled with the fonts.
