# /// script
# requires-python = ">=3.10"
# dependencies = ["simplecadapi", "marimo"]
#
# [tool.simplecadapi]
# kind = "part"
# id = "bracket"
# revision = "1.0.0"
# ///
import marimo
app = marimo.App()

with app.setup:
    import simplecadapi as scad
    import fixture_shape as geom


@app.cell
def _():
    bracket = scad.make_part_rpart("bracket", geom.make_stock())
    return (bracket,)


if __name__ == "__main__":
    app.run()
