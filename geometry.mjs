// 版式几何：半开位置范围、标记矩形、旋转与可印外框判定。
//
// 坐标约定（与 fixtures/README.md 的交换约定一致）：
//   size = [width, height]：width 为打印头横向（列 x）可合成栅格数，
//                          height 为进纸方向（行 y）的行数；位置按半开区间 [start, end) 计。
//   mark = [[x0, y0], [x1, y1]]：不可裁标记区域的两个对角角点，归一化为
//                          半开矩形 { x0, y0, x1, y1 }（覆盖列 [x0,x1)、行 [y0,y1)）。
//   printable = [width, height]：设备校色/规格给出的有效版式外框（裁边范围）。
//   stock / rows = [start, end]：纸段坐标或版式行范围，同样是半开区间。

/** 半开区间长度。 */
export function rangeLength(range) {
  return Math.max(0, range[1] - range[0]);
}

/** 半开区间 a 是否包含点 p（start <= p < end）。 */
export function rangeContains(range, p) {
  return range[0] <= p && p < range[1];
}

/** 两个半开区间的交，无交返回 null。 */
export function intersectRanges(a, b) {
  const start = Math.max(a[0], b[0]);
  const end = Math.min(a[1], b[1]);
  return start < end ? [start, end] : null;
}

/** 合并若干半开区间（返回排序、不重叠的并集）。 */
export function mergeRanges(ranges) {
  const sorted = ranges
    .map(([s, e]) => [Math.min(s, e), Math.max(s, e)])
    .filter(([s, e]) => e > s)
    .sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const r of sorted) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) {
      last[1] = Math.max(last[1], r[1]);
    } else {
      merged.push([...r]);
    }
  }
  return merged;
}

/** 区间并集的总长度。 */
export function unionLength(ranges) {
  return mergeRanges(ranges).reduce((sum, [s, e]) => sum + (e - s), 0);
}

/**
 * 把记录里的 mark（两个对角角点）解析为归一化半开矩形。
 * 例：D1.mark = [[0,6],[3,7]] -> { x0:0, y0:6, x1:3, y1:7 }
 *     即画面底边最后一行、宽 3 列的编号保护区。
 */
export function markRect(mark) {
  if (!Array.isArray(mark) || mark.length !== 2 || !Array.isArray(mark[0]) || !Array.isArray(mark[1])) {
    throw new TypeError('mark 必须是两个 [x,y] 角点组成的数组');
  }
  const [[ax, ay], [bx, by]] = mark;
  return {
    x0: Math.min(ax, bx),
    y0: Math.min(ay, by),
    x1: Math.max(ax, bx),
    y1: Math.max(ay, by),
  };
}

/** 旋转后的外框尺寸。rotationDeg 只接受 0/90/180/270（顺时针）。 */
export function rotateSize(size, rotationDeg) {
  const [w, h] = size;
  const q = ((Math.round(rotationDeg / 90) % 4) + 4) % 4;
  return q % 2 === 0 ? [w, h] : [h, w];
}

/**
 * 旋转标记矩形的边界坐标（半开边界映射）。
 * 90° 顺时针：原边界 (x, y) -> 新坐标 (h - y, x)，新外框为 [h, w]。
 */
export function rotateRect(rect, size, rotationDeg) {
  const [w, h] = size;
  const q = ((Math.round(rotationDeg / 90) % 4) + 4) % 4;
  const { x0, y0, x1, y1 } = rect;
  switch (q) {
    case 0:
      return { x0, y0, x1, y1 };
    case 1:
      return { x0: h - y1, y0: x0, x1: h - y0, y1: x1 };
    case 2:
      return { x0: w - x1, y0: h - y1, x1: w - x0, y1: h - y0 };
    case 3:
      return { x0: y0, y0: w - x1, x1: y1, y1: w - x0 };
    default:
      throw new Error(`不支持的旋转角度 ${rotationDeg}`);
  }
}

/** 生成某订单在指定朝向下的完整版式（外框 + 变换后的标记区）。 */
export function transformOrder(order, rotationDeg = 0) {
  const rotation = Number(rotationDeg) || 0;
  if (rotation !== 0 && !order.rotate) {
    return {
      rotation,
      allowed: false,
      width: order.size[0],
      height: order.size[1],
      mark: markRect(order.mark),
      reason: '订单未允许调整朝向',
    };
  }
  const [width, height] = rotateSize(order.size, rotation);
  const mark = rotateRect(markRect(order.mark), order.size, rotation);
  return { rotation, allowed: true, width, height, mark };
}

/**
 * 判定版式能否落入设备有效外框（裁边范围）。
 * 返回每个轴向的溢出量，以及标记区是否被裁掉。
 * 半开范围允许恰好相等（外框 [7,6] 容纳旋转后的 D1 [7,6]）。
 */
export function fitPrintable(layout, printable) {
  const [pw, ph] = printable;
  const overflowX = Math.max(0, layout.width - pw);
  const overflowY = Math.max(0, layout.height - ph);
  const mark = layout.mark;
  const markOutside =
    mark.x0 < 0 || mark.y0 < 0 || mark.x1 > pw || mark.y1 > ph;
  const fits = overflowX === 0 && overflowY === 0 && !markOutside;
  const croppedAxes = [];
  if (overflowX > 0) croppedAxes.push('x');
  if (overflowY > 0) croppedAxes.push('y');
  return {
    fits,
    overflow: { x: overflowX, y: overflowY },
    croppedAxes,
    markOutside,
    reason: !fits
      ? markOutside
        ? '标记区域超出设备裁边范围，底部编号会被裁掉'
        : `版式超出可印外框（${croppedAxes.join('/')} 向溢出）`
      : null,
  };
}

/** 行区间并集是否完整覆盖所需行区间 [needStart, needEnd)。 */
export function coversRows(rowRanges, needStart, needEnd) {
  const union = mergeRanges(rowRanges);
  let cursor = needStart;
  for (const [s, e] of union) {
    if (e <= cursor) continue;
    if (s > cursor) return false;
    cursor = e;
    if (cursor >= needEnd) return true;
  }
  return cursor >= needEnd;
}
