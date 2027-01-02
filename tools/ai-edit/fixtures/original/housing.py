# /// script
# requires-python = ">=3.10"
# dependencies = ["simplecadapi", "marimo"]
#
# [tool.simplecadapi]
# kind = "part"
# id = "housing"
# revision = "1.0.0"
# ///
import marimo
app = marimo.App()

with app.setup:
    import simplecadapi as scad
    import bearing_geometry as geom


@app.cell
def _():
    housing = scad.make_part_rpart("housing", geom.housing())
    return (housing,)


if __name__ == "__main__":
    app.run()
