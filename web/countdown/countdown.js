const announcement = Date.parse('2026-12-03T16:39:49Z');
const target = Date.parse(document.querySelector('#target-time').dateTime);
const units = ['days', 'hours', 'minutes', 'seconds'].map((id) => document.getElementById(id));
const label = document.querySelector('#timer-label');
const progress = document.querySelector('#progress');

function updateCountdown() {
  const now = Date.now();
  const remaining = Math.max(0, Math.ceil((target - now) / 1000));
  const values = [
    Math.floor(remaining / 86400),
    Math.floor(remaining / 3600) % 24,
    Math.floor(remaining / 60) % 60,
    remaining % 60,
  ];

  for (const [index, unit] of units.entries()) {
    const value = String(values[index]).padStart(2, '0');
    if (unit.textContent !== value) unit.textContent = value;
  }

  const elapsed = Math.min(1, Math.max(0, (now - announcement) / (target - announcement)));
  progress.style.width = `${elapsed * 100}%`;

  if (remaining > 0) {
    label.textContent = 'Estimated testnet target';
    window.setTimeout(updateCountdown, (target - now) % 1000 || 1000);
  } else {
    label.textContent = 'Estimated target reached · check the announcement';
  }
}

const canvas = document.querySelector('#orbital');
const context = canvas.getContext('2d');

function drawOrbital() {
  if (!context) return;

  const { width, height } = canvas.getBoundingClientRect();
  const resolution = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = width * resolution;
  canvas.height = height * resolution;
  context.scale(resolution, resolution);
  context.translate(width * 0.59, height * 0.51);

  const radius = Math.min(width, height) * 0.39;
  const glow = context.createRadialGradient(0, 0, 0, 0, 0, radius * 1.35);
  glow.addColorStop(0, '#bcff3a25');
  glow.addColorStop(1, '#bcff3a00');
  context.fillStyle = glow;
  context.fillRect(-width, -height, width * 2, height * 2);

  for (let ring = 0; ring < 30; ring++) {
    const tilt = ring * Math.PI / 30;
    for (let step = 0; step < 86; step++) {
      const phase = step * Math.PI / 43;
      const x = radius * Math.cos(phase);
      const y = radius * 0.41 * Math.sin(phase);
      const brightness = (Math.sin(phase + tilt * 3) + 1) / 2;
      context.fillStyle = `rgba(213, 255, 107, ${0.12 + brightness * 0.58})`;
      context.beginPath();
      context.arc(x * Math.cos(tilt) - y * Math.sin(tilt), x * Math.sin(tilt) + y * Math.cos(tilt), 0.52 + brightness * 0.73, 0, Math.PI * 2);
      context.fill();
    }
  }
}

updateCountdown();
drawOrbital();
window.addEventListener('resize', drawOrbital);
