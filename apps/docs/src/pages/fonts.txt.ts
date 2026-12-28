import inter from "@fontsource-variable/inter/LICENSE?raw";
import mono from "@fontsource-variable/jetbrains-mono/LICENSE?raw";

export function GET() {
  return new Response(inter + "\n" + mono, {
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}
