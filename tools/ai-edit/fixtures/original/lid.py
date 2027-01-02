# /// script
# requires-python = ">=3.10"
# dependencies = ["simplecadapi", "marimo"]
#
# [tool.simplecadapi]
# kind = "part"
# id = "lid"
# revision = "1.0.0"
# ///
import marimo
app = marimo.App()

with app.setup:
    import simplecadapi as scad
    import bearing_geometry as geom


@app.cell
def _():
    lid = scad.make_part_rpart("lid", geom.lid())
    return (lid,)


if __name__ == "__main__":
    app.run()
