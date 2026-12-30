// Check the pixel centre against the projected section in CSS pixels.
module.exports = function isContourPixel(r, g, b, x, y, box) {
  // MSAA can spread the orange section over two columns (Intel UHD: B=111..120).
  // The R/B bounds give R-B >= 92. Also require green above blue to exclude the red axis.
  return r > 220 && g > 80 && g < 187 && b < 130 && g - b > 20 &&
    x >= box[0] - 3 && x <= box[2] + 3 && y >= box[1] - 3 && y <= box[3] + 3;
};
