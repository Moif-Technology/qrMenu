// "Your order is ready" alert on the ticket page: two short tones, a vibration
// and a blinking tab title until the guest looks at the page.
// Browsers only allow sound/vibration after the guest has tapped the page once
// (they did, placing the order); if blocked it fails silently and the title
// and the WhatsApp message still reach them.
export function alertOrderReady(title) {
  try {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    const ctx = new Ctx();
    [0, 0.28].forEach((at, i) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.frequency.value = i ? 1046 : 784; // G5 then C6
      gain.gain.setValueAtTime(0.0001, ctx.currentTime + at);
      gain.gain.exponentialRampToValueAtTime(0.25, ctx.currentTime + at + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + at + 0.24);
      osc.connect(gain).connect(ctx.destination);
      osc.start(ctx.currentTime + at);
      osc.stop(ctx.currentTime + at + 0.25);
    });
    setTimeout(() => ctx.close(), 800);
  } catch {
    /* sound not allowed */
  }
  navigator.vibrate?.([200, 100, 200]);

  const original = document.title;
  let on = false;
  const blink = setInterval(() => {
    on = !on;
    document.title = on ? title : original;
  }, 1000);
  const stop = () => {
    clearInterval(blink);
    document.title = original;
    document.removeEventListener("visibilitychange", onVisible);
  };
  const onVisible = () => document.visibilityState === "visible" && setTimeout(stop, 4000);
  document.addEventListener("visibilitychange", onVisible);
  setTimeout(stop, 60000);
  return stop;
}
