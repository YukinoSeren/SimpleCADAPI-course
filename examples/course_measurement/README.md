# M-01 固定测量样例

在仓库根目录打开 `examples/course_measurement/view_baselines.py`，从下拉菜单选择对象。样例与专项测试使用同一个构造函数。坐标以毫米表示。

| 样例 | 定位 | 参考读数 |
| --- | --- | --- |
| cube | 原点至 (20, 0, 0) 的两个顶点和连接边 | 20 mm |
| quarter_cylinder | 顶面 z = 8 的第一象限圆弧，端点 (5, 0, 8) 和 (0, 5, 8) | 弧长 5π/2 mm，直径 10 mm，半径 5 mm |
| hole_plate | z = 8 的居中孔边，板的上下面 | 直径 10 mm，板厚 8 mm |
| two_hole_plate | z = 8 上圆心 x = −12 和 x = 12 的两孔口 | 圆心距 24 mm，最近距离 21.3 mm |
| left_block、right_block | 分别取 z = 1 的顶面和 z = 5 的底面 | 支撑平面距 4 mm，有限面距 5 mm |
| straight_prism、angled_prism | 从 (0, 0, 0) 到 (5, 0, 0)，以及从 (0, 0, 3) 到 (−5, 5, 3) 的两边 | 夹角 45°，最近距离 3 mm |
| distance_vertex、distance_a、distance_b、distance_c、distance_face | V (0, 0, 4)，A (0, 0, 0)–(10, 0, 0)，B (4, 3, 4)–(8, 3, 4)，C (3, −2, 0)–(3, 2, 0)，F 为 z = 0 的顶面 | V–C 5 mm，V–F 4 mm，A–B 5 mm，B–F 4 mm |

源码 SDK 环境运行 `python -B -m pytest -q test/test_scene_measure.py`。测试从固体边界按坐标定位实体，断言命中唯一后用样例名称和模型拓扑索引关联锚点。
