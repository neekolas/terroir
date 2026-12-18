import inter from "@fontsource-variable/inter/LICENSE?raw";
import jetbrains from "@fontsource-variable/jetbrains-mono/LICENSE?raw";
import grotesk from "@fontsource-variable/space-grotesk/LICENSE?raw";
import plex from "@fontsource/ibm-plex-mono/LICENSE?raw";

export function GET() {
  return new Response([inter, jetbrains, grotesk, plex].join("\n\n"), {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}
