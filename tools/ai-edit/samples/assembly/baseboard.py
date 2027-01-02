# /// script
# requires-python = ">=3.10"
# dependencies = ["simplecadapi", "marimo"]
#
# [tool.simplecadapi]
# kind = "part"
# id = "baseboard"
# revision = "1.0.0"
# ///
import marimo
app = marimo.App()

with app.setup:
    import simplecadapi as scad
    import stock_form as geom


@app.cell
def _():
    # ---- params ----
    board_height = 8.0  # ui: slider(8, 32, step=0.5, unit="mm")
    return (board_height,)


@app.cell
def _(board_height):
    baseboard = scad.make_part_rpart("baseboard", geom.make_stock(board_height))
    return (baseboard,)


if __name__ == "__main__":
    app.run()
