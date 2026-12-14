# /// script
# requires-python = ">=3.10"
# dependencies = ["simplecadapi", "marimo"]
# ///
"""Select a fixed M-01 solid for inspection in the source editor."""

import marimo

app = marimo.App()

with app.setup:
    from pathlib import Path
    from runpy import run_path

    import marimo as mo

    from simplecadapi._cpp._native import _from_occt as wrap_solid
    from simplecadapi.inspect.brep.model import BRepModel

    build_baselines = run_path(str(Path(__file__).resolve().with_name("baselines.py")))["build_baselines"]


@app.cell
def _():
    models = build_baselines()
    sample = mo.ui.dropdown(list(models), value="cube", label="测量样例")
    sample
    return models, sample


@app.cell
def _(models, sample):
    (body,) = BRepModel.from_shape(models[sample.value]).bodies
    measurement_sample = wrap_solid(body)
    return (measurement_sample,)


if __name__ == "__main__":
    app.run()
