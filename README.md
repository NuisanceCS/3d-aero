# Air Drag

A simple way to easily import models and check their aerodynamics.

A wind tunnel for 3D models that runs on this PC. Double-click the **Air Drag** shortcut to start it. Close the window to quit; a test that is still running finishes first.

1. Drop in a model (STL, OBJ, STEP, 3MF, GLB, PLY, OFF). Its own surface is kept as it is, including game models made of loose panels. Gaps too small for the wind to notice don't matter. To close real openings, tick **Fill openings when adding a model**, or look under **Fix this model** afterwards.
2. Check which way it faces. The app guesses, then you can drag the rings to turn it, click a ring's label for a quarter turn, or press **Set front** or **Set top** and click that side. Hold Shift while dragging to turn freely instead of in 15° steps. Pick car, plane or other on the left.
3. Check the size and set the wind speed.
4. Set the air density if you want something other than sea level. Thinner air means less drag.
5. Press **Play wind** to watch the air flow around the model live. Particles turn orange and red as the air loses energy, which is where drag comes from. The **Undisturbed air** slider fades out air the model isn't affecting. A few scout particles go first, then most of the rest are sent where the scouts lost energy, so the crowd shows where the drag is, not where there's more air. The **Particles** slider sets how many there are.
6. Press **Measure drag** to get the numbers. This takes a few minutes.
7. Tick two or more tests to compare them.

## Good to know

- **Play wind** runs a coarse simulation on the graphics card. It's for seeing the flow, not for numbers: on smooth shapes it makes air break away too early. It plays in slow motion, because the graphics card can't work the air out any faster. Air density doesn't change how it looks.
- Compare designs at the same quality setting. Differences between designs are more reliable than any single number.
- The air is treated as fully turbulent and incompressible, so results are weakest for small, slow models and for wings near stall. Speeds are capped at 100 m/s (224 mph).
- Wheels don't spin, and nothing flows through radiators or engines unless the model has open ducts.

## Folders

| Folder | What's in it |
|---|---|
| `app` | The app itself |
| `library`, `runs` | Your models and test results |
| `solver`, `mpi` | OpenFOAM v2512 (GPL) and Microsoft MPI, unpacked here rather than installed |
| `tests` | `test_geometry.py` checks importing, `validate.py` checks drag against published figures |

## Setting it up from GitHub

This repository holds only the app. It leaves out your models and results, and the software it runs on:

1. Put this folder somewhere without spaces in its path, on Windows with an up-to-date Edge.
2. Install Python 3.14, then run `python -m venv .venv` and `.venv\Scripts\pip install -r requirements.txt` in it.
3. Start it with `.venv\Scripts\pythonw app\server.py`. **Play wind** works from here.
4. **Measure drag** also needs the `solver` and `mpi` folders, copied from a PC that already has them.

Don't move or rename this folder: the shortcut and the app's Python setup point to it, and OpenFOAM can't handle spaces in its path. If the app won't start, look in `app.log`.
