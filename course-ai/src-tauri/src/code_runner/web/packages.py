"""numpy、pandas、matplotlib 在这里怎么用：算时间之前先载入；画的图交给界面；表格拆成一格一格。

由 py-worker.js 装成模块 `coursepilot_packages`，用户的代码看不到它。版本是钉死的（见 packages.rs），
所以下面碰了几处 matplotlib、pandas 的内部；升级时先跑一遍 `code_runner_check`。
"""

import sys
import types

# 课上的代码爱点名要这些中文字体，都当成我们拿到的那一个（电脑自带的，见 packages.rs）。
CHINESE_FONTS = """
SimHei|SimSun|NSimSun|Microsoft YaHei|Microsoft YaHei UI|Microsoft JhengHei|KaiTi|KaiTi_GB2312|FangSong
FangSong_GB2312|LiSu|YouYuan|DengXian|STSong|STHeiti|STKaiti|STFangsong|STXihei|STZhongsong|PingFang SC
PingFang HK|PingFang TC|Heiti SC|Heiti TC|Hiragino Sans GB|Songti SC|Kaiti SC|Arial Unicode MS|Noto Sans CJK SC
Noto Serif CJK SC|Noto Sans SC|Source Han Sans SC|Source Han Sans CN|WenQuanYi Zen Hei|WenQuanYi Micro Hei
Droid Sans Fallback|黑体|宋体|微软雅黑|楷体|仿宋
""".strip().replace("\n", "|").split("|")

# 图的清晰度：界面上按一半大小显示；长边再长也不超过这么多像素。
DPI = 200
MAX_PIXELS = 2400
# 一张表最多列这么多行、这么多列。
MAX_ROWS = 200
MAX_COLUMNS = 40
# 打印数组、表格时一行多宽：输出区比终端窄。
LINE_WIDTH = 64

_image = _table = None


def connect(image, table):
    """图（PNG 的字节）和表往哪送。"""
    global _image, _table
    _image, _table = image, table


def load(names, font):
    """按名字载入；`font` 是中文字体在哪，没有就是 None。"""
    for name in names:
        if name not in sys.modules:
            _LOADERS[name](font)


def _load_numpy(font):
    import numpy

    numpy.set_printoptions(linewidth=LINE_WIDTH)


def _load_pandas(font):
    import pandas

    pandas.set_option("display.width", LINE_WIDTH)
    # 中文占两格，列才对得齐。
    pandas.set_option("display.unicode.east_asian_width", True)


# ---- matplotlib ----


def _load_matplotlib(font):
    import warnings

    import matplotlib
    from matplotlib.backend_bases import FigureManagerBase
    from matplotlib.backends.backend_agg import FigureCanvasAgg

    class Manager(FigureManagerBase):
        def show(self):
            """`fig.show()` 不等人看：留到跑完一起给。"""

        @classmethod
        def pyplot_show(cls, *, block=None):
            # 和弹窗口一样：`plt.show()` 看完就关掉；`plt.pause()`、交互模式下的不等，留到最后。
            if block or (block is None and not matplotlib.is_interactive()):
                show_figures()

    class Canvas(FigureCanvasAgg):
        manager_class = Manager

    # 环境变量 MPLBACKEND 指着它（py-worker.js）。
    backend = types.ModuleType("coursepilot_mpl")
    backend.FigureCanvas, backend.FigureManager = Canvas, Manager
    sys.modules[backend.__name__] = backend
    # 课上的代码常写 use("TkAgg")：这里没有窗口，只有这一种画法。
    matplotlib.use = lambda *args, **kwargs: None
    import matplotlib.pyplot

    matplotlib.pyplot.switch_backend(matplotlib.rcParams["backend"])
    matplotlib.pyplot.switch_backend = lambda *args, **kwargs: None
    # matplotlib 自己画字时冒出来的，不是用户的代码有问题。
    warnings.filterwarnings("ignore", message="The [xy] parameter as float was deprecated")
    if font:
        _use_chinese(font)


def _use_chinese(font):
    """matplotlib 自带的字体没有中文：哪种字体都在后面垫上这一个，点名要中文字体的也给它。"""
    import os

    from matplotlib import font_manager

    manager = font_manager.fontManager
    for name in CHINESE_FONTS:
        manager.ttflist.append(font_manager.FontEntry(fname=font, name=name, size="scalable"))
    find = manager._find_fonts_by_props
    default = font_manager.findfont("DejaVu Sans")

    def with_chinese(prop, *args, **kwargs):
        found = find(prop, *args, **kwargs)
        # 指着 C:\\Windows\\Fonts 里某个文件的：这里没有那个文件。
        found = [path if os.path.exists(path) else font for path in found]
        # 有的中文字体没有减号这类符号，再垫一层默认的。
        return list(dict.fromkeys([*found, font, default]))

    manager._find_fonts_by_props = with_chinese


def _send(to, *what):
    # 没换行的那半句还在 Python 手里，先让它出去，先后才对。
    sys.stdout.flush()
    to(*what)


def show_figures():
    """把画好的图都交出去，关掉。"""
    helpers = sys.modules.get("matplotlib._pylab_helpers")
    if helpers is None:
        return
    managers = helpers.Gcf.get_all_fig_managers()
    helpers.Gcf.destroy_all()
    for manager in managers:
        figure = manager.canvas.figure
        if figure.axes or figure.texts:
            _send(_image, _png(figure))


def _png(figure):
    import io

    width, height = figure.get_size_inches()
    # 裁到正好装下标题和刻度；有东西画到老远去了就不裁，照原来的大小。
    box = figure.get_tightbbox()
    tight = box.width < width * 1.5 and box.height < height * 1.5
    size = max(box.width, box.height) if tight else max(width, height)
    out = io.BytesIO()
    figure.savefig(
        out,
        format="png",
        dpi=min(DPI, MAX_PIXELS / size),
        bbox_inches="tight" if tight else None,
    )
    return out.getvalue()


# ---- 最后一行的值、`display(…)` ----


def show(value):
    """认得的就照自己的样子给出去，返回 True；别的交给调用的人打印。"""
    cells = _cells(value)
    if cells:
        _send(_table, *cells)
        return True
    return _is_drawing(value)


def display(*values):
    """Jupyter 里的 `display`。"""
    for value in values:
        if not show(value):
            print(value)


def _is_drawing(value):
    """`plt.plot(…)` 返回的那些线、坐标轴：图会给，对象本身没什么可看的。"""
    if type(value).__module__.startswith("matplotlib."):
        return True
    if isinstance(value, (list, tuple)):
        return any(map(_is_drawing, value[:8]))
    return getattr(value, "dtype", None) == object and hasattr(value, "flat") and any(map(_is_drawing, value.flat[:8]))


def _cells(value):
    """DataFrame、Series 拆成（列名，一行行，后面还有没有）。"""
    pandas = sys.modules.get("pandas")
    if pandas is None or not isinstance(value, (pandas.DataFrame, pandas.Series)):
        return None
    from pandas.io.formats.format import DataFrameFormatter

    frame = value if isinstance(value, pandas.DataFrame) else value.to_frame("" if value.name is None else value.name)
    part = frame.iloc[:MAX_ROWS, :MAX_COLUMNS]
    with pandas.option_context("display.max_colwidth", 200):
        shape = DataFrameFormatter(part)
        body = [[cell.strip() for cell in shape.format_col(i)] for i in range(part.shape[1])]
    # 行的名字也占一列；分组用了几列就是几列。
    levels = [part.index.get_level_values(i) for i in range(part.index.nlevels)]
    # 日期照 pandas 自己的写法：正好零点的不写时分秒。
    names = [[str(name).strip() for name in level._format_flat(include_name=False)] for level in levels]
    columns = [*map(_label, part.index.names), *map(_label, part.columns)]
    rows = [list(cells) for cells in zip(*names, *body)]
    if frame.shape[1] > MAX_COLUMNS:
        columns.append("…")
        for row in rows:
            row.append("…")
    return columns, rows, len(frame) > MAX_ROWS


def _label(name):
    parts = name if isinstance(name, tuple) else [name]
    return " / ".join(str(part).strip() for part in parts if part is not None and part != "")


# ---- 编程题判分 ----


def same(got, want):
    """有数组、表格的才归这里比，别的返回 None。小数放宽到和普通的数一样。"""
    pandas, numpy = sys.modules.get("pandas"), sys.modules.get("numpy")
    if pandas is not None:
        kinds = (pandas.DataFrame, pandas.Series, pandas.Index)
        if isinstance(want, kinds):
            return _same_frame(pandas, got, want)
        if isinstance(got, kinds):
            got = got.to_numpy() if not isinstance(want, dict) else got.to_dict()
            return got == want if isinstance(got, dict) else same(got, want)
    if numpy is None or not (isinstance(got, numpy.ndarray) or isinstance(want, numpy.ndarray)):
        return None
    try:
        got, want = numpy.asarray(got), numpy.asarray(want)
    except ValueError:
        return False
    if got.shape != want.shape:
        return False
    try:
        return bool(numpy.allclose(got, want, rtol=1e-6, atol=1e-9, equal_nan=True))
    except TypeError:
        return bool((got == want).all())


def _same_frame(pandas, got, want):
    if type(got) is not type(want):
        return False
    check = {
        pandas.DataFrame: pandas.testing.assert_frame_equal,
        pandas.Series: pandas.testing.assert_series_equal,
    }.get(type(want))
    try:
        if check is None:
            pandas.testing.assert_index_equal(got, want, exact=False, check_names=False)
        else:
            check(got, want, check_dtype=False, check_index_type=False, check_names=False, rtol=1e-6, atol=1e-9)
        return True
    except AssertionError:
        return False


def written(value):
    """写给人看的样子：一个 numpy 的数写成 0.5，不写 np.float64(0.5)。"""
    numpy = sys.modules.get("numpy")
    if numpy is not None and isinstance(value, numpy.generic):
        value = value.item()
    return repr(value)


_LOADERS = {"numpy": _load_numpy, "pandas": _load_pandas, "matplotlib": _load_matplotlib}
