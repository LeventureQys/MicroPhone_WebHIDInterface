import type { VoicePhase } from '../../shared/voice';

type RGB = readonly [number, number, number];

interface Look {
  readonly light: RGB;
  readonly shade: RGB;
  readonly motion: number;
  readonly spread: number;
  readonly pulse: number;
  readonly sweep: number;
}

const LOOK: Record<VoicePhase, Look> = {
  reconnecting: { light: [230, 186, 132], shade: [154, 112, 155], motion: 1, spread: 5, pulse: .5, sweep: .7 },
  starting:     { light: [119, 207, 255], shade: [142, 133, 252], motion: 1.8, spread: 4, pulse: .75, sweep: 1 },
  warming:      { light: [125, 229, 242], shade: [114, 144, 255], motion: 1.4, spread: 6, pulse: .58, sweep: .84 },
  waiting:      { light: [128, 234, 219], shade: [89, 144, 235], motion: .62, spread: 4, pulse: .24, sweep: .23 },
  listening:    { light: [124, 255, 215], shade: [67, 176, 253], motion: 1.3, spread: 11, pulse: .60, sweep: .54 },
  transcribing: { light: [136, 223, 255], shade: [115, 151, 255], motion: 2.1, spread: 8, pulse: .55, sweep: .82 },
  thinking:     { light: [183, 175, 255], shade: [108, 154, 252], motion: 2.0, spread: 7, pulse: .45, sweep: 1 },
  applying:     { light: [135, 241, 239], shade: [95, 198, 255], motion: 1.9, spread: 5, pulse: .75, sweep: .92 },
  confirming:   { light: [255, 216, 152], shade: [245, 154, 135], motion: .84, spread: 6, pulse: .65, sweep: .47 },
  speaking:     { light: [186, 238, 255], shade: [153, 141, 253], motion: 1.6, spread: 9, pulse: 1, sweep: .48 },
  error:        { light: [238, 164, 164], shade: [178, 112, 152], motion: .45, spread: 2, pulse: .12, sweep: .18 },
};

const TAU = Math.PI * 2;
const FIELD = 256;
const mix = (a: number, b: number, weight: number): number => a + (b - a) * weight;

function blend(a: RGB, b: RGB, weight: number): RGB {
  return [mix(a[0], b[0], weight), mix(a[1], b[1], weight), mix(a[2], b[2], weight)];
}

function paint(rgb: RGB, alpha: number): string {
  return `rgba(${Math.round(rgb[0])}, ${Math.round(rgb[1])}, ${Math.round(rgb[2])}, ${alpha})`;
}

export function mountVoiceOrb(canvas: HTMLCanvasElement): (phase: VoicePhase, level: number) => void {
  const context = canvas.getContext('2d');
  if (!context) return () => {};
  const ctx: CanvasRenderingContext2D = context;

  const preference = matchMedia('(prefers-reduced-motion: reduce)');
  let phase: VoicePhase = 'starting';
  let look: Look = LOOK.starting;
  let targetLevel = 0;
  let level = 0;
  let time = 0;
  let entrance = 0;
  let lastFrame: number | undefined;
  let frame = 0;

  function draw(): void {
    const { light, shade, spread, pulse, sweep } = look;
    const scale = canvas.width / FIELD;
    const reveal = preference.matches ? 1 : entrance;
    const flow = time;
    const drift = Math.sin(flow * 1.07);
    const contour = spread * (1 + level * 1.35);
    const radius = 48 + drift * pulse * 1.9 + level * 8;
    ctx.setTransform(scale, 0, 0, scale, canvas.width / 2, canvas.height / 2);
    ctx.clearRect(-FIELD / 2, -FIELD / 2, FIELD, FIELD);
    ctx.globalAlpha = reveal;

    const glow = ctx.createRadialGradient(0, 0, radius * .59, 0, 0, 118);
    glow.addColorStop(0, paint(light, .26 + level * .11));
    glow.addColorStop(.64, paint(shade, .08));
    glow.addColorStop(1, paint(shade, 0));
    ctx.fillStyle = glow;
    ctx.fillRect(-128, -128, 256, 256);

    ctx.globalAlpha = reveal * .69;
    ctx.lineWidth = .65;
    ctx.strokeStyle = paint(light, .23);
    for (const guide of [72, 98, 112]) {
      ctx.beginPath();
      ctx.arc(0, 0, guide, 0, TAU);
      ctx.stroke();
    }
    for (let tick = 0; tick < 48; tick++) {
      const angle = tick * TAU / 48;
      const major = tick % 6 === 0;
      const inside = major ? 106 : 109.8;
      ctx.strokeStyle = paint(light, major ? .56 : .25);
      ctx.beginPath();
      ctx.moveTo(Math.cos(angle) * inside, Math.sin(angle) * inside);
      ctx.lineTo(Math.cos(angle) * 112, Math.sin(angle) * 112);
      ctx.stroke();
    }

    ctx.globalAlpha = reveal;
    ctx.lineCap = 'round';
    for (let index = 0; index < 2; index++) {
      const orbit = index === 0 ? 98 : 112;
      const angle = -Math.PI * .6 + flow * (index === 0 ? .62 : -.4) + index * Math.PI;
      const span = .24 + sweep * (index === 0 ? 1.44 : .65);
      ctx.strokeStyle = paint(index === 0 ? light : shade, .16 + sweep * .49);
      ctx.lineWidth = index === 0 ? 1.7 : 1.15;
      ctx.beginPath();
      ctx.arc(0, 0, orbit, angle, angle + span);
      ctx.stroke();
      ctx.fillStyle = paint(index === 0 ? light : shade, .40 + sweep * .52);
      ctx.beginPath();
      ctx.arc(Math.cos(angle + span) * orbit, Math.sin(angle + span) * orbit, index === 0 ? 1.8 : 1.25, 0, TAU);
      ctx.fill();
    }

    const travel = phase === 'confirming' ? -1 : 1;
    for (let ripple = 0; ripple < 2; ripple++) {
      const offset = (flow * .26 + ripple * .5) % 1;
      const wave = radius + 4 + (travel === 1 ? offset : 1 - offset) * (40 + level * 8);
      ctx.strokeStyle = paint(light, Math.sin(Math.PI * offset) * pulse * (.16 + level * .36));
      ctx.lineWidth = .85;
      ctx.beginPath();
      ctx.arc(0, 0, wave, 0, TAU);
      ctx.stroke();
    }

    const spectrum = ctx.createLinearGradient(-88, 60, 89, -57);
    spectrum.addColorStop(0, paint(shade, .86));
    spectrum.addColorStop(.62, paint(light, .96));
    spectrum.addColorStop(1, paint(blend(light, [255, 255, 255], .34), .90));
    ctx.strokeStyle = spectrum;
    for (let strand = 0; strand < 3; strand++) {
      ctx.beginPath();
      for (let point = 0; point <= 120; point++) {
        const angle = point * TAU / 120;
        const wave = Math.sin(angle * 3 + flow * 1.4 + strand * 1.55)
          + Math.sin(angle * 5 - flow * 1.12 + strand) * .38;
        const distance = 64 + strand * 5 + wave * contour * .64 + level * 7;
        const x = Math.cos(angle) * distance;
        const y = Math.sin(angle) * distance;
        if (point === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.closePath();
      ctx.globalAlpha = reveal * ([.83, .66, .35][strand] + level * .12);
      ctx.lineWidth = strand === 0 ? 1.25 : .8;
      ctx.stroke();
    }

    ctx.globalAlpha = reveal;
    ctx.save();
    ctx.beginPath();
    ctx.arc(0, 0, radius, 0, TAU);
    ctx.clip();
    const hover = drift * 6;
    const surface = ctx.createRadialGradient(-radius * .38 + hover, -radius * .46, 0, 0, 0, radius);
    surface.addColorStop(0, paint(blend(light, [249, 255, 255], .77), 1));
    surface.addColorStop(.26, paint(light, 1));
    surface.addColorStop(.62, paint(blend(light, shade, .74), 1));
    surface.addColorStop(.88, paint(blend(shade, [13, 21, 40], .56), 1));
    surface.addColorStop(1, paint(blend(shade, [11, 18, 30], .86), 1));
    ctx.fillStyle = surface;
    ctx.fillRect(-radius, -radius, radius * 2, radius * 2);

    const reflection = ctx.createRadialGradient(radius * .47, radius * .75, 0, radius * .47, radius * .75, radius);
    reflection.addColorStop(0, paint(shade, .72));
    reflection.addColorStop(1, paint(shade, 0));
    ctx.fillStyle = reflection;
    ctx.fillRect(-radius, -radius, radius * 2, radius * 2);
    ctx.restore();
    ctx.strokeStyle = paint(light, .49);
    ctx.lineWidth = .7;
    ctx.beginPath();
    ctx.arc(0, 0, radius, 0, TAU);
    ctx.stroke();
    ctx.globalAlpha = 1;
  }

  function animate(now: number): void {
    if (preference.matches || document.hidden) {
      schedule();
      return;
    }
    const dt = Math.min((now - (lastFrame ?? now)) / 1000, .04);
    lastFrame = now;
    const target = LOOK[phase];
    const weight = 1 - Math.exp(-dt * 5.5);
    look = {
      light: blend(look.light, target.light, weight),
      shade: blend(look.shade, target.shade, weight),
      motion: mix(look.motion, target.motion, weight),
      spread: mix(look.spread, target.spread, weight),
      pulse: mix(look.pulse, target.pulse, weight),
      sweep: mix(look.sweep, target.sweep, weight),
    };
    const attack = targetLevel > level ? 19 : 6;
    level = mix(level, targetLevel, 1 - Math.exp(-dt * attack));
    entrance = mix(entrance, 1, 1 - Math.exp(-dt * 4.2));
    time += dt * look.motion;
    draw();
    frame = requestAnimationFrame(animate);
  }

  function schedule(): void {
    cancelAnimationFrame(frame);
    lastFrame = undefined;
    if (document.hidden) return;
    if (preference.matches) {
      look = LOOK[phase];
      level = 0;
      draw();
    } else {
      frame = requestAnimationFrame(animate);
    }
  }

  function resize(): void {
    const size = Math.max(1, Math.round(canvas.getBoundingClientRect().width * Math.min(devicePixelRatio, 2)));
    if (canvas.width !== size) canvas.width = canvas.height = size;
    draw();
  }

  new ResizeObserver(resize).observe(canvas);
  document.addEventListener('visibilitychange', schedule);
  preference.addEventListener('change', schedule);
  schedule();

  return (next, input) => {
    phase = next;
    const capturing = next === 'waiting' || next === 'listening' || next === 'confirming';
    targetLevel = capturing && Number.isFinite(input) ? Math.min(1, Math.max(0, input)) : 0;
    if (preference.matches) schedule();
  };
}
