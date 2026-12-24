// Works out how the air meets a changed model, away from the page so the picture doesn't stop meanwhile.
import { solidify } from '/live.js';

let next = null;
onmessage = e => {
  if (!next) setTimeout(() => {           // only the newest shape matters
    const { job, scene, lay, grip } = next;
    next = null;
    try {
      const { flags, near, frontal, wings } = solidify(scene, lay, grip);
      postMessage({ job, flags, near, frontal, wings }, [flags.buffer, near.buffer]);
    } catch (err) { postMessage({ job, error: err.message }); }
  });
  next = e.data;
};
