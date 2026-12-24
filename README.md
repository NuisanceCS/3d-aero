# Air Drag

A simple way to easily import models and check their aerodynamics.

A wind tunnel for 3D models that runs on this PC. Double-click the **Air Drag** shortcut to start it. Close the window to quit; a test that is still running finishes first.

1. Drop in a model (STL, OBJ, STEP, 3MF, GLB, PLY, OFF). Its own surface is kept as it is, including game models made of loose panels. Gaps too small for the wind to notice don't matter. To close real openings, tick **Fill openings when adding a model**, or look under **Fix this model** afterwards.
2. Check which way it faces. The app guesses, then you can drag the rings to turn it, click a ring's label for a quarter turn, or press **Set front** or **Set top** and click that side. Hold Shift while dragging to turn freely instead of in 15° steps. Pick car, plane or other on the left.
3. For a car, choose its wheels. **Add wheels** centers four in the arches and sets the ride height so the tires touch the road. Pick the wheel size in inches, then a tire size sold for it, like 205/45 R17. Drag a wheel in the view to move it: along the car, or in and out. The other side always matches, and front and rear move together unless you untick that. **Has wheels** finds the wheels already in the model. Both kinds spin at road speed, in Play wind and in Measure drag.
4. Check the size and set the wind speed.
5. Set the air density if you want something other than sea level. Thinner air means less drag.
6. Press **Play wind** to watch the air flow around the model live. Particles turn orange and red as the air loses energy, which is where drag comes from. The **Undisturbed air** slider fades out air the model isn't affecting. A few scout particles go first, then most of the rest are sent where the scouts lost energy, so the crowd shows where the drag is, not where there's more air. The **Particles** slider sets how many there are, and **Natural drift** makes them wander like real air does (it only changes how they look).
7. Press **Measure drag** to get the numbers. **Draft** takes a minute or two but can be off by a fifth, and more on lift, so use it for a first look. **Quick** and up take a few minutes or more. The result has several views:
   - **Drag**: red spots add drag, by being pushed at the front or sucked back at the rear. Blue spots are sucked forward, which cancels some of it. The haze behind is slowed air. Slowed air is orange or red in every view.
   - **Downforce**: blue spots are pressed down, red ones lifted. The arrows show how much lands on the front and rear wheels, if the car has wheels.
   - **Wing** (cars): how strong the air is around the car, averaged over the width of a wing. Drag the yellow wing to read a spot. It's a map of the car without that wing, so test the real one to be sure.
   - **Setup** and **Last result** at the top left switch between the two.
8. To try a part, such as a wing, save it as its own file and press **Add a part**. The app lays it down like a wing above the tail, or leaves it where it is if you drew it in the car's own file. Click the part to select it, then drag it into place, pull one of its arrows to move it one way only, or type the numbers. Click beside it when you're done. Dragging a part that isn't selected only turns the view. Tick **One on each side** for a mirrored pair. Untick a part to take it off the car. Most of the detail goes to the part, the rest of the model is done roughly, and you get the part's own drag and downforce.
   - **Find the best spot** tests the part at several heights, places along the car and angles, plus once without it, and ranks the spots by downforce, drag or both. The see-through copies show what will be tested. **Use the best spot** moves the part there.
   - Parts can be added, dragged and taken off while Play wind is running. The air adjusts to them within a few moments, and the view says whether a wing pushes down or lifts up.
   - The part can touch or sink into the car. Air can't get between two pieces that overlap.
   - If the part is already joined to the model, tick **Focus on one part** instead, click it, and pull the dots to fit the box. Test with and without the part using the same box.
9. Tick two or more tests to compare them.

**Ctrl+Z** takes back the last change to the setup, and **Ctrl+Y** or **Ctrl+Shift+Z** puts it back: moving parts and wheels, turning the model, sizes, wind and everything else on the left. It starts afresh when you pick another model or reopen the app. Deleting models, parts and tests can't be undone.

## Good to know

- **Play wind** runs a coarse simulation on the graphics card. It's for seeing the flow, not for numbers. On one game model, the speed of the air over the roof and behind the rear window was on average within 10% of Measure drag's. The push on the whole car is much less reliable: its drag came out 9% too low on a simple car and 39% too high on that game model, so the app doesn't show it. On round shapes air still breaks away too early. On planes the flow and lift are roughly right, but the live view can't work out their drag. It also has 350 N too much lift on both cars, so don't judge a car's downforce by it. It plays in slow motion, because the graphics card can't work the air out any faster.
- The first time you press Play wind, the app times your graphics card and picks a level of detail it can keep moving. **Detail** in the wind panel overrides that. On a slow card the flow is rougher. Planes need the High setting: with less, their lift can even point the wrong way.
- Compare designs at the same quality setting. Differences between designs are more reliable than any single number.
- Wings are too thin for Play wind's cells, so a separate part shaped like a wing is worked out from its cross-sections instead. For the sample wing alone, its downforce was within 8% of Measure drag at 0°, 5° and 10°. Behind the roof of one game model it was 30 to 40% too strong (207 N against 154 N at one height). Wings that are part of the car's own model, thick wings, and wings mostly touching the car don't get this, so Play wind shows too little of their downforce.
- A part's own lift or downforce is right to about 3%, checked against theory on a plain wing. What it does to a whole car is less certain: on one game model, a finer test agreed on the downforce a wing added (168 N against 167 N) but not on its drag (24 N against 31 N). Trust the order of the spots more than small gaps.
- The air is treated as fully turbulent and incompressible, so results are weakest for small, slow models and for wings near stall. Speeds are capped at 100 m/s (224 mph).
- A car going straight can still show some side force, because the air behind it settles to one side. On the road it swaps sides and averages out, so ignore it unless you set a side wind.
- Game models are shells of loose panels. Measure drag keeps air from creeping in through gaps up to about 1% of the model's length, without changing the model. Bigger openings let air in.
- Added wheels are hollow, with five spokes that really turn, so air goes through them. There are no brakes behind them. With **Has wheels**, Play wind doesn't turn the spokes, but Measure drag does. Nothing flows through radiators or engines unless the model has open ducts.

## Folders

| Folder | What's in it |
|---|---|
| `app` | The app itself |
| `library`, `runs` | Your models and test results |
| `solver`, `mpi` | OpenFOAM v2512 (GPL) and Microsoft MPI, unpacked here rather than installed |
| `tests` | `test_geometry.py` checks importing, `test_wheels.py` checks wheels, `test_parts.py` and `test_spots.mjs` check separate parts and their ranking, `test_lift.mjs` checks wings in Play wind, `test_history.mjs` checks undo, `validate.py` checks drag against published figures |

## Setting it up from GitHub

This repository holds only the app. It leaves out your models and results, and the software it runs on:

1. Put this folder somewhere without spaces in its path, on Windows with an up-to-date Edge.
2. Install Python 3.14, then run `python -m venv .venv` and `.venv\Scripts\pip install -r requirements.txt` in it.
3. Start it with `.venv\Scripts\pythonw app\server.py`. **Play wind** works from here.
4. **Measure drag** also needs the `solver` and `mpi` folders, copied from a PC that already has them.

Don't move or rename this folder: the shortcut and the app's Python setup point to it, and OpenFOAM can't handle spaces in its path. If the app won't start, look in `app.log`.
