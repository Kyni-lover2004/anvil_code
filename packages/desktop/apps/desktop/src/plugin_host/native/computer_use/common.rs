use serde_json::Value;

/// Reads the requested maximum image edge, clamped to the tool contract's 640..=2048 range.
pub(super) fn max_width(args: &Value) -> u32 {
    args.get("maxWidth").and_then(Value::as_u64).unwrap_or(1440).clamp(640, 2048) as u32
}

pub(super) const COORDINATES: &str =
    "For an image pixel (u, v), use screen x = captureX + u * logicalWidth / imageWidth and y = captureY + v * logicalHeight / imageHeight.";

/// Converts tightly packed RGBA pixels to RGB.
pub(super) fn rgba_to_rgb(rgba: &[u8], width: u32, height: u32) -> Result<Vec<u8>, String> {
    let pixels = (width as usize).checked_mul(height as usize).ok_or("Image dimensions overflow")?;
    if rgba.len() < pixels.checked_mul(4).ok_or("Image dimensions overflow")? {
        return Err("Captured image buffer is too small".into());
    }
    let mut rgb = Vec::with_capacity(pixels * 3);
    for chunk in rgba.chunks_exact(4) {
        rgb.extend_from_slice(&chunk[..3]);
    }
    Ok(rgb)
}

/// Resizes RGB pixels down to `max_w` and encodes them as JPEG.
pub(super) fn encode_jpeg(
    rgb: Vec<u8>,
    width: u32,
    height: u32,
    max_w: u32,
    quality: u8,
) -> Result<(Vec<u8>, u32, u32), String> {
    if width == 0 || height == 0 {
        return Err("Captured image has zero dimensions".into());
    }
    let expected = (width as usize)
        .checked_mul(height as usize)
        .and_then(|p| p.checked_mul(3))
        .ok_or("Image dimensions overflow")?;
    if rgb.len() < expected {
        return Err("Captured RGB buffer is too small".into());
    }
    let edge = width.max(height);
    let (dst_w, dst_h, pixels) = if edge <= max_w {
        (width, height, rgb)
    } else {
        let scale = |n: u32| ((u64::from(n) * u64::from(max_w) + u64::from(edge) / 2) / u64::from(edge)).max(1) as u32;
        let (dst_w, dst_h) = (scale(width), scale(height));
        let scaled = downscale_bilinear(&rgb, width, height, dst_w, dst_h);
        (dst_w, dst_h, scaled)
    };
    if dst_w > u16::MAX as u32 || dst_h > u16::MAX as u32 {
        return Err("Captured image is too large to encode".into());
    }
    let mut out = Vec::new();
    let mut encoder = jpeg_encoder::Encoder::new(&mut out, quality);
    encoder.set_sampling_factor(jpeg_encoder::SamplingFactor::F_1_1);
    encoder
        .encode(&pixels, dst_w as u16, dst_h as u16, jpeg_encoder::ColorType::Rgb)
        .map_err(|e| format!("Failed to encode screenshot: {e}"))?;
    Ok((out, dst_w, dst_h))
}

fn downscale_bilinear(src: &[u8], src_w: u32, src_h: u32, dst_w: u32, dst_h: u32) -> Vec<u8> {
    let mut dst = vec![0u8; dst_w as usize * dst_h as usize * 3];
    let x_ratio = if dst_w > 1 { src_w.saturating_sub(1) as f64 / (dst_w - 1) as f64 } else { 0.0 };
    let y_ratio = if dst_h > 1 { src_h.saturating_sub(1) as f64 / (dst_h - 1) as f64 } else { 0.0 };
    for y in 0..dst_h {
        let sy = (y as f64 * y_ratio).min(src_h.saturating_sub(1) as f64);
        let y0 = sy.floor() as u32;
        let y1 = (y0 + 1).min(src_h - 1);
        let fy = sy - y0 as f64;
        for x in 0..dst_w {
            let sx = (x as f64 * x_ratio).min(src_w.saturating_sub(1) as f64);
            let x0 = sx.floor() as u32;
            let x1 = (x0 + 1).min(src_w - 1);
            let fx = sx - x0 as f64;
            let p00 = ((y0 * src_w + x0) as usize) * 3;
            let p10 = ((y0 * src_w + x1) as usize) * 3;
            let p01 = ((y1 * src_w + x0) as usize) * 3;
            let p11 = ((y1 * src_w + x1) as usize) * 3;
            let out = ((y * dst_w + x) as usize) * 3;
            for c in 0..3 {
                let top = src[p00 + c] as f64 * (1.0 - fx) + src[p10 + c] as f64 * fx;
                let bottom = src[p01 + c] as f64 * (1.0 - fx) + src[p11 + c] as f64 * fx;
                dst[out + c] = (top * (1.0 - fy) + bottom * fy).round().clamp(0.0, 255.0) as u8;
            }
        }
    }
    dst
}
