"""Tabletop replay for candidate identity rules, using substitute messages."""


def query_current(expected, payload):
    keys = ("epoch", "binding", "target", "planeRevision", "requestId")
    return all(expected[key] == payload[key] for key in keys)


def verify_section_restore():
    old = dict(epoch=1, binding="m", target="right", planeRevision=7, requestId=21,
               planeMm=30)
    dragging = dict(old, planeRevision=8, requestId=22, planeMm=35)
    restored = dict(old, planeRevision=9, requestId=23)
    assert not query_current(restored, old)
    assert not query_current(restored, dragging)
    assert query_current(restored, restored)
    assert not query_current(restored, dict(restored, epoch=2))
    print("restore 30: old 35 and equal-plane old 30 discarded; new 30 accepted")


def verify_model_gate():
    def can_query(publish, active, complete, resolved, displayed):
        return publish == active and complete and resolved and displayed

    for index in range(3):
        gates = [True, True, True]
        gates[index] = False
        assert not can_query(8, 8, *gates)
    assert not can_query(7, 8, True, True, True)
    assert can_query(8, 8, True, True, True)
    print("publish gate: each missing condition and older publication rejected")


def verify_import_owner():
    def may_write(binding, token, active_binding, latest, admissible):
        return binding == active_binding and token == latest and admissible

    assert not may_write("m", 1, "m", 2, True)
    assert may_write("m", 2, "m", 2, True)
    assert not may_write("m", 2, "m-next", 2, True)
    assert not may_write("m", 2, "m", 2, False)
    established = {"binding": "m", "token": 2, "camera": "B", "annotations": ["B"]}
    if may_write("m", 1, established["binding"], established["token"], True):
        established.update(camera="A", annotations=["A"])
    assert established["camera"] == "B" and established["annotations"] == ["B"]
    print("import: newer write wins; binding replacement and loss of admission invalidate")


if __name__ == "__main__":
    verify_model_gate()
    verify_section_restore()
    verify_import_owner()
