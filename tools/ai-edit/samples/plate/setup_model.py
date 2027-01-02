# /// script
# requires-python = ">=3.10"
# dependencies = ["simplecadapi", "marimo"]
#
# [tool.simplecadapi]
# kind = "assembly"
# id = "stage"
# revision = "1.0.0"
# ///
import marimo
app = marimo.App()

with app.setup:
    import simplecadapi as scad


@app.cell
def _():
    board = scad.use("bracket.py")
    return (board,)


@app.cell
def _(board):
    _base = scad.make_assembly_rassembly(assembly_id="stage", name="独立双孔安装板")
    stage = scad.add_component_rassembly(_base, board, "mount",
              scad.identity_placement_rplacement(), name="独立双孔安装板")
    return (stage,)


if __name__ == "__main__":
    app.run()
