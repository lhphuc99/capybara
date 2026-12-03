/**
 * A large picture that arrives late: on a page opened with ?perf=lcp, its Largest Contentful Paint. Detailed enough
 * to weigh about 45 KB, as Chrome leaves images under 0.05 bits per pixel out of LCP; not more, as thousands of
 * shapes take long to draw without a GPU.
 */
export async function GET() {
  await new Promise((resolve) => setTimeout(resolve, 2_600));
  let seed = 7;
  const random = () => ((seed = (seed * 16807) % 2147483647) - 1) / 2147483646;
  const leaves: string[] = [];
  for (let i = 0; i < 600; i++) {
    const hue = Math.round(90 + random() * 50);
    leaves.push(
      `<ellipse cx="${(random() * 960).toFixed(1)}" cy="${(120 + random() * 240).toFixed(1)}" rx="${(6 + random() * 12).toFixed(1)}" ry="${(4 + random() * 6).toFixed(1)}" fill="hsl(${hue} ${Math.round(35 + random() * 30)}% ${Math.round(28 + random() * 30)}%)"/>`,
    );
  }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="960" height="360" viewBox="0 0 960 360"><rect width="960" height="360" fill="#f6d9a8"/><circle cx="760" cy="80" r="50" fill="#f4a259"/>${leaves.join('')}</svg>`;
  return new Response(svg, { headers: { 'content-type': 'image/svg+xml', 'cache-control': 'no-store' } });
}
