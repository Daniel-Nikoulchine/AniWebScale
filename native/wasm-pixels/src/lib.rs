
struct Composer {
    acc: Vec<f32>,
    weights: Vec<f32>,
    rgba: Vec<u8>,
    downscaled: Vec<u8>,
    fx: Vec<f32>,
    batch_stage: Vec<f32>,
    tiles_stage: Vec<u32>,
    out_w: u32,
    out_h: u32,
}

static mut COMPOSER: Option<Composer> = None;

fn composer() -> &'static mut Composer {
    #[allow(static_mut_refs)]
    unsafe {
        if COMPOSER.is_none() {
            COMPOSER = Some(Composer {
                acc: Vec::new(),
                weights: Vec::new(),
                rgba: Vec::new(),
                downscaled: Vec::new(),
                fx: Vec::new(),
                batch_stage: Vec::new(),
                tiles_stage: Vec::new(),
                out_w: 0,
                out_h: 0,
            });
        }
        COMPOSER.as_mut().unwrap()
    }
}

#[inline(always)]
fn ramp_value(i: u32, len: u32, feather: u32) -> f32 {
    len.saturating_sub(1).saturating_sub(i).min(i).saturating_add(1).min(feather) as f32
}

fn checked_out_pixels(out_w: u32, out_h: u32) -> usize {
    const MAX_OUT_PIXELS: u64 = (u32::MAX as u64) / 4;
    let pixels = (out_w as u64) * (out_h as u64);
    assert!(
        pixels <= MAX_OUT_PIXELS,
        "pixels.wasm compose: {out_w}x{out_h} exceeds the output cap"
    );
    pixels as usize
}

#[cfg(target_arch = "wasm32")]
#[target_feature(enable = "simd128")]
unsafe fn pack_blocks_simd(
    r_plane: &[f32],
    g_plane: &[f32],
    b_plane: &[f32],
    weights: Option<&[f32]>,
    out: &mut [u8],
    blocks: usize,
) {
    use std::arch::wasm32::*;
    let zero = f32x4_splat(0.0);
    let one_f = f32x4_splat(1.0);
    let scale = f32x4_splat(255.0);
    let half = f32x4_splat(0.5);
    let alpha = i32x4_splat(-1);
    for blk in 0..blocks {
        let base = blk * 4;
        let mut rv = v128_load(r_plane.as_ptr().add(base) as *const v128);
        let mut gv = v128_load(g_plane.as_ptr().add(base) as *const v128);
        let mut bv = v128_load(b_plane.as_ptr().add(base) as *const v128);
        if let Some(w) = weights {
            let w_raw = v128_load(w.as_ptr().add(base) as *const v128);
            let wv = v128_bitselect(one_f, w_raw, f32x4_eq(w_raw, zero));
            rv = f32x4_div(rv, wv);
            gv = f32x4_div(gv, wv);
            bv = f32x4_div(bv, wv);
        }
        let channel = |v: v128| {
            i32x4_trunc_sat_f32x4(f32x4_add(
                f32x4_mul(f32x4_min(f32x4_max(v, zero), one_f), scale),
                half,
            ))
        };
        let r = channel(rv);
        let g = channel(gv);
        let b = channel(bv);
        let rg = i8x16_shuffle::<0, 16, 4, 20, 8, 24, 12, 28, 0, 16, 4, 20, 8, 24, 12, 28>(r, g);
        let ba = i8x16_shuffle::<0, 16, 4, 20, 8, 24, 12, 28, 0, 16, 4, 20, 8, 24, 12, 28>(b, alpha);
        let packed = i8x16_shuffle::<0, 1, 16, 17, 2, 3, 18, 19, 4, 5, 20, 21, 6, 7, 22, 23>(rg, ba);
        v128_store(out.as_mut_ptr().add(base * 4) as *mut v128, packed);
    }
}

fn pack_planar(
    r_plane: &[f32],
    g_plane: &[f32],
    b_plane: &[f32],
    weights: Option<&[f32]>,
    out: &mut [u8],
) -> usize {
    let n = r_plane
        .len()
        .min(g_plane.len())
        .min(b_plane.len())
        .min(out.len() / 4);
    #[cfg(target_arch = "wasm32")]
    {
        let blocks = n / 4;
        if blocks > 0 {
            #[allow(unused_unsafe)]
            unsafe {
                pack_blocks_simd(r_plane, g_plane, b_plane, weights, out, blocks);
            }
            return blocks * 4;
        }
    }
    #[allow(unreachable_code)]
    0
}

#[cfg(target_arch = "wasm32")]
#[target_feature(enable = "simd128")]
unsafe fn normalize_blocks_simd(acc: &mut [f32], weights: &[f32], out_pixels: usize, blocks: usize) {
    use std::arch::wasm32::*;
    let zero = f32x4_splat(0.0);
    let one_f = f32x4_splat(1.0);
    for blk in 0..blocks {
        let base = blk * 4;
        let w_raw = v128_load(weights.as_ptr().add(base) as *const v128);
        let wv = v128_bitselect(one_f, w_raw, f32x4_eq(w_raw, zero));
        for plane in 0..3 {
            let off = plane * out_pixels + base;
            let v = v128_load(acc.as_ptr().add(off) as *const v128);
            v128_store(acc.as_mut_ptr().add(off) as *mut v128, f32x4_div(v, wv));
        }
    }
}

fn normalize_acc(acc: &mut [f32], weights: &[f32], out_pixels: usize) {
    let mut start = 0;
    #[cfg(target_arch = "wasm32")]
    {
        let blocks = out_pixels / 4;
        if blocks > 0 {
            #[allow(unused_unsafe)]
            unsafe {
                normalize_blocks_simd(acc, weights, out_pixels, blocks);
            }
            start = blocks * 4;
        }
    }
    #[allow(unreachable_code)]
    for i in start..out_pixels {
        let w = if weights[i] == 0.0 { 1.0 } else { weights[i] };
        acc[i] /= w;
        acc[out_pixels + i] /= w;
        acc[2 * out_pixels + i] /= w;
    }
}

#[no_mangle]
pub extern "C" fn stage_ptr(kind: u32, len_bytes: u32) -> u32 {
    let c = composer();
    match kind {
        0 => {
            let n = (len_bytes / 4) as usize;
            c.batch_stage.resize(n, 0.0);
            c.batch_stage.as_ptr() as u32
        }
        1 => {
            let n = (len_bytes / 4) as usize;
            c.tiles_stage.resize(n, 0);
            c.tiles_stage.as_ptr() as u32
        }
        _ => panic!("pixels.wasm stage_ptr: unknown staging kind {kind}"),
    }
}

fn accumulate_tile(
    mut acc_planes: [&mut [f32]; 3],
    weights: &mut [f32],
    tile_rgb: &[f32],
    fx: &mut [f32],
    base_x: usize,
    base_y: usize,
    up_w: usize,
    up_h: usize,
    out_w: usize,
    feather: u32,
) {
    debug_assert!(tile_rgb.len() >= 3 * up_w * up_h);
    debug_assert!(fx.len() >= up_w);
    for (col, f) in fx.iter_mut().enumerate().take(up_w) {
        *f = ramp_value(col as u32, up_w as u32, feather);
    }
    let fx = &fx[..up_w];
    for row in 0..up_h {
        let wy = ramp_value(row as u32, up_h as u32, feather);
        let src_row = row * up_w;
        let out_row = (base_y + row) * out_w + base_x;
        for (ch, acc_plane) in acc_planes.iter_mut().enumerate() {
            let rgb_row = &tile_rgb[ch * up_w * up_h + src_row..ch * up_w * up_h + src_row + up_w];
            let acc_row = &mut acc_plane[out_row..out_row + up_w];
            for (a, (r, f)) in acc_row.iter_mut().zip(rgb_row.iter().zip(fx.iter())) {
                let w = if *f < wy { *f } else { wy };
                *a += *r * w;
            }
        }
        let wsum_row = &mut weights[out_row..out_row + up_w];
        for (s, f) in wsum_row.iter_mut().zip(fx.iter()) {
            let w = if *f < wy { *f } else { wy };
            *s += w;
        }
    }
}

fn accumulate_tiles(
    c: &mut Composer,
    out_w: u32,
    out_h: u32,
    feather: u32,
    ntiles: u32,
    tile_out_w: u32,
    tile_out_h: u32,
) -> usize {
    c.out_w = out_w;
    c.out_h = out_h;
    let out_pixels = checked_out_pixels(out_w, out_h);
    c.acc.resize(3 * out_pixels, 0.0);
    c.acc.fill(0.0);
    c.weights.resize(out_pixels, 0.0);
    c.weights.fill(0.0);
    let tile_pixels_u64 = (tile_out_w as u64) * (tile_out_h as u64);
    let need_batch = (ntiles as u64) * 3 * tile_pixels_u64;
    assert!(
        tile_pixels_u64 <= usize::MAX as u64,
        "pixels.wasm compose: tile size overflow"
    );
    assert!(
        (c.batch_stage.len() as u64) >= need_batch,
        "pixels.wasm compose: batch staging too small"
    );
    assert!(
        (c.tiles_stage.len() as u64) >= (ntiles as u64) * 2,
        "pixels.wasm compose: tile staging too small"
    );
    let tile_pixels = tile_pixels_u64 as usize;
    let max_fx = tile_out_w as usize;
    c.fx.resize(max_fx.max(1), 0.0);
    for b in 0..(ntiles as usize) {
        let tx = c.tiles_stage[b * 2];
        let ty = c.tiles_stage[b * 2 + 1];
        let end_x = tx.checked_add(tile_out_w).expect("pixels.wasm compose: tile x overflow");
        let end_y = ty.checked_add(tile_out_h).expect("pixels.wasm compose: tile y overflow");
        assert!(end_x <= out_w);
        assert!(end_y <= out_h);
        let (acc_r, rest) = c.acc.split_at_mut(out_pixels);
        let (acc_g, acc_b) = rest.split_at_mut(out_pixels);
        let tile_rgb = &c.batch_stage[b * 3 * tile_pixels..(b + 1) * 3 * tile_pixels];
        accumulate_tile(
            [acc_r, acc_g, acc_b],
            &mut c.weights,
            tile_rgb,
            &mut c.fx,
            tx as usize,
            ty as usize,
            tile_out_w as usize,
            tile_out_h as usize,
            out_w as usize,
            feather,
        );
    }
    out_pixels
}

#[no_mangle]
pub extern "C" fn compose_exec(
    out_w: u32,
    out_h: u32,
    feather: u32,
    ntiles: u32,
    tile_out_w: u32,
    tile_out_h: u32,
) {
    let c = composer();
    let out_pixels = accumulate_tiles(c, out_w, out_h, feather, ntiles, tile_out_w, tile_out_h);
    c.rgba.resize(4 * out_pixels, 0);
    let packed = {
        let (acc_r, rest) = c.acc.split_at(out_pixels);
        let (acc_g, acc_b) = rest.split_at(out_pixels);
        pack_planar(acc_r, acc_g, acc_b, Some(&c.weights), &mut c.rgba)
    };
    for i in packed..out_pixels {
        let w = if c.weights[i] == 0.0 {
            1.0
        } else {
            c.weights[i]
        };
        let r = (c.acc[i] / w).max(0.0).min(1.0) * 255.0 + 0.5;
        let g = (c.acc[out_pixels + i] / w).max(0.0).min(1.0) * 255.0 + 0.5;
        let bl = (c.acc[2 * out_pixels + i] / w).max(0.0).min(1.0) * 255.0 + 0.5;
        c.rgba[4 * i] = r as u8;
        c.rgba[4 * i + 1] = g as u8;
        c.rgba[4 * i + 2] = bl as u8;
        c.rgba[4 * i + 3] = 255;
    }
}

#[no_mangle]
pub extern "C" fn compose_planar_exec(
    out_w: u32,
    out_h: u32,
    feather: u32,
    ntiles: u32,
    tile_out_w: u32,
    tile_out_h: u32,
) {
    let c = composer();
    let out_pixels = accumulate_tiles(c, out_w, out_h, feather, ntiles, tile_out_w, tile_out_h);
    normalize_acc(&mut c.acc, &c.weights, out_pixels);
}

#[no_mangle]
pub extern "C" fn compose_output_ptr() -> u32 {
    composer().rgba.as_ptr() as u32
}

#[no_mangle]
pub extern "C" fn compose_output_len() -> u32 {
    composer().rgba.len() as u32
}

#[no_mangle]
pub extern "C" fn acc_output_ptr() -> u32 {
    composer().acc.as_ptr() as u32
}

#[no_mangle]
pub extern "C" fn acc_output_len() -> u32 {
    ((composer().acc.len() as u64) * 4) as u32
}

#[no_mangle]
pub extern "C" fn compose_single_exec(pixels: u32) {
    let c = composer();
    let out_pixels = checked_out_pixels(pixels, 1);
    assert!(c.batch_stage.len() >= 3 * out_pixels);
    c.rgba.resize(4 * out_pixels, 0);
    let (r_plane, rest) = c.batch_stage.split_at(out_pixels);
    let (g_plane, b_plane) = rest.split_at(out_pixels);
    let packed = pack_planar(r_plane, g_plane, b_plane, None, &mut c.rgba);
    for (((r, g), b), out) in r_plane[packed..]
        .iter()
        .zip(g_plane[packed..].iter())
        .zip(b_plane[packed..].iter())
        .zip(c.rgba[4 * packed..].chunks_exact_mut(4))
    {
        out[0] = (r.max(0.0).min(1.0) * 255.0 + 0.5) as u8;
        out[1] = (g.max(0.0).min(1.0) * 255.0 + 0.5) as u8;
        out[2] = (b.max(0.0).min(1.0) * 255.0 + 0.5) as u8;
        out[3] = 255;
    }
}

#[inline]
fn js_round_to_u8(value: f64) -> u8 {

    (value.round() as i64).rem_euclid(256) as u8
}

#[no_mangle]
pub extern "C" fn downscale_exec(src_w: u32, src_h: u32, dst_w: u32, dst_h: u32) {
    assert!(dst_w > 0 && dst_h > 0, "pixels.wasm downscale: empty destination");
    let c = composer();
    let src_pixels = checked_out_pixels(src_w, src_h);
    assert_eq!(c.rgba.len(), 4 * src_pixels, "pixels.wasm downscale: source buffer mismatch");
    let dst_pixels = checked_out_pixels(dst_w, dst_h);
    let src = std::mem::take(&mut c.rgba);
    let mut dst = std::mem::take(&mut c.downscaled);
    dst.resize(4 * dst_pixels, 0);
    let is_pow2 = |v: u32| v > 0 && (v & (v - 1)) == 0;
    if src_w % dst_w == 0 && src_h % dst_h == 0 && is_pow2(src_w / dst_w) && is_pow2(src_h / dst_h) {
        let fx = (src_w / dst_w) as u64;
        let fy = (src_h / dst_h) as u64;
        let area = fx * fy;
        let half = area / 2;
        let shift = (src_w / dst_w).trailing_zeros() + (src_h / dst_h).trailing_zeros();
        let src_w_usize = src_w as usize;
        for dy in 0..dst_h as u64 {
            for dx in 0..dst_w as u64 {
                let mut r: u64 = 0;
                let mut g: u64 = 0;
                let mut b: u64 = 0;
                for sy in 0..fy {
                    let mut o = (((dy * fy + sy) as usize) * src_w_usize + (dx * fx) as usize) * 4;
                    for _ in 0..fx {
                        r += src[o] as u64;
                        g += src[o + 1] as u64;
                        b += src[o + 2] as u64;
                        o += 4;
                    }
                }
                let d = ((dy * dst_w as u64 + dx) * 4) as usize;
                dst[d] = ((r + half) >> shift) as u8;
                dst[d + 1] = ((g + half) >> shift) as u8;
                dst[d + 2] = ((b + half) >> shift) as u8;
                dst[d + 3] = 255;
            }
        }
        c.rgba = src;
        c.downscaled = dst;
        return;
    }
    let src_w_f = src_w as f64;
    let src_h_f = src_h as f64;
    let dst_w_f = dst_w as f64;
    let dst_h_f = dst_h as f64;
    let mut col_starts = Vec::with_capacity(dst_w as usize);
    let mut col_ends = Vec::with_capacity(dst_w as usize);
    for dx in 0..dst_w {
        col_starts.push((dx as f64 * src_w_f) / dst_w_f);
        col_ends.push(((dx + 1) as f64 * src_w_f) / dst_w_f);
    }
    for dy in 0..dst_h {
        let y_start = (dy as f64 * src_h_f) / dst_h_f;
        let y_end = ((dy + 1) as f64 * src_h_f) / dst_h_f;
        for dx in 0..dst_w {
            let x_start = col_starts[dx as usize];
            let x_end = col_ends[dx as usize];
            let mut r = 0.0f64;
            let mut g = 0.0f64;
            let mut b = 0.0f64;
            let mut area = 0.0f64;
            let mut sy = y_start.floor() as i64;
            while (sy as f64) < y_end && sy < src_h as i64 {
                let y_overlap = ((sy as f64) + 1.0).min(y_end) - (sy as f64).max(y_start);
                let row_offset = (sy * src_w as i64) as usize;
                let mut sx = x_start.floor() as i64;
                while (sx as f64) < x_end && sx < src_w as i64 {
                    let x_overlap = ((sx as f64) + 1.0).min(x_end) - (sx as f64).max(x_start);
                    let weight = x_overlap * y_overlap;
                    let o = (row_offset + sx as usize) * 4;
                    r += src[o] as f64 * weight;
                    g += src[o + 1] as f64 * weight;
                    b += src[o + 2] as f64 * weight;
                    area += weight;
                    sx += 1;
                }
                sy += 1;
            }
            let d = ((dy * dst_w + dx) * 4) as usize;
            dst[d] = js_round_to_u8(r / area);
            dst[d + 1] = js_round_to_u8(g / area);
            dst[d + 2] = js_round_to_u8(b / area);
            dst[d + 3] = 255;
        }
    }
    c.rgba = src;
    c.downscaled = dst;
}

#[no_mangle]
pub extern "C" fn downscale_output_ptr() -> u32 {
    composer().downscaled.as_ptr() as u32
}

#[no_mangle]
pub extern "C" fn downscale_output_len() -> u32 {
    composer().downscaled.len() as u32
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lcg(seed: u64) -> impl FnMut() -> f32 {
        let mut state = seed;
        move || {
            state = state
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            ((state >> 33) as f32) / (u32::MAX as f32) * 2.0 - 0.25
        }
    }

    fn scalar_compose(
        batch: &[f32],
        tiles_xy: &[(u32, u32)],
        tile_out_w: usize,
        tile_out_h: usize,
        out_w: usize,
        out_h: usize,
        feather: u32,
    ) -> Vec<u8> {
        let out_pixels = out_w * out_h;
        let mut acc = vec![0.0f32; 3 * out_pixels];
        let mut weights = vec![0.0f32; out_pixels];
        let tile_pixels = tile_out_w * tile_out_h;
        let ramp =
            |i: usize, len: usize| -> f32 { (i.min(len - 1 - i) + 1).min(feather as usize) as f32 };
        for (b, &(tx, ty)) in tiles_xy.iter().enumerate() {
            for row in 0..tile_out_h {
                let wy = ramp(row, tile_out_h);
                for col in 0..tile_out_w {
                    let w = ramp(col, tile_out_w).min(wy);
                    let src = row * tile_out_w + col;
                    let out = (ty as usize + row) * out_w + tx as usize + col;
                    for ch in 0..3 {
                        acc[ch * out_pixels + out] +=
                            batch[b * 3 * tile_pixels + ch * tile_pixels + src] * w;
                    }
                    weights[out] += w;
                }
            }
        }
        pack_rgba(&acc, &weights, out_pixels)
    }

    fn pack_rgba(acc: &[f32], weights: &[f32], out_pixels: usize) -> Vec<u8> {
        let mut rgba = vec![0u8; 4 * out_pixels];
        for i in 0..out_pixels {
            let w = if weights[i] == 0.0 { 1.0 } else { weights[i] };
            rgba[4 * i] = ((acc[i] / w).max(0.0).min(1.0) * 255.0).round() as u8;
            rgba[4 * i + 1] = ((acc[out_pixels + i] / w).max(0.0).min(1.0) * 255.0).round() as u8;
            rgba[4 * i + 2] =
                ((acc[2 * out_pixels + i] / w).max(0.0).min(1.0) * 255.0).round() as u8;
            rgba[4 * i + 3] = 255;
        }
        rgba
    }

    fn production_compose(
        batch: &[f32],
        tiles_xy: &[(u32, u32)],
        tile_out_w: usize,
        tile_out_h: usize,
        out_w: usize,
        out_h: usize,
        feather: u32,
    ) -> Vec<u8> {
        let out_pixels = out_w * out_h;
        let tile_pixels = tile_out_w * tile_out_h;
        let mut acc = vec![0.0f32; 3 * out_pixels];
        let mut weights = vec![0.0f32; out_pixels];
        let mut fx = vec![0.0f32; tile_out_w.max(1)];
        for (b, &(tx, ty)) in tiles_xy.iter().enumerate() {
            let (acc_r, rest) = acc.split_at_mut(out_pixels);
            let (acc_g, acc_b) = rest.split_at_mut(out_pixels);
            let tile_rgb = &batch[b * 3 * tile_pixels..(b + 1) * 3 * tile_pixels];
            accumulate_tile(
                [acc_r, acc_g, acc_b],
                &mut weights,
                tile_rgb,
                &mut fx,
                tx as usize,
                ty as usize,
                tile_out_w,
                tile_out_h,
                out_w,
                feather,
            );
        }
        pack_rgba(&acc, &weights, out_pixels)
    }

    fn scalar_compose_planar(
        batch: &[f32],
        tiles_xy: &[(u32, u32)],
        tile_out_w: usize,
        tile_out_h: usize,
        out_w: usize,
        out_h: usize,
        feather: u32,
    ) -> Vec<f32> {
        let out_pixels = out_w * out_h;
        let mut acc = vec![0.0f32; 3 * out_pixels];
        let mut weights = vec![0.0f32; out_pixels];
        let tile_pixels = tile_out_w * tile_out_h;
        let ramp =
            |i: usize, len: usize| -> f32 { (i.min(len - 1 - i) + 1).min(feather as usize) as f32 };
        for (b, &(tx, ty)) in tiles_xy.iter().enumerate() {
            for row in 0..tile_out_h {
                let wy = ramp(row, tile_out_h);
                for col in 0..tile_out_w {
                    let w = ramp(col, tile_out_w).min(wy);
                    let src = row * tile_out_w + col;
                    let out = (ty as usize + row) * out_w + tx as usize + col;
                    for ch in 0..3 {
                        acc[ch * out_pixels + out] +=
                            batch[b * 3 * tile_pixels + ch * tile_pixels + src] * w;
                    }
                    weights[out] += w;
                }
            }
        }
        for i in 0..out_pixels {
            let w = if weights[i] == 0.0 { 1.0 } else { weights[i] };
            for ch in 0..3 {
                acc[ch * out_pixels + i] /= w;
            }
        }
        acc
    }

    fn production_compose_planar(
        batch: &[f32],
        tiles_xy: &[(u32, u32)],
        tile_out_w: usize,
        tile_out_h: usize,
        out_w: usize,
        out_h: usize,
        feather: u32,
    ) -> Vec<f32> {
        let out_pixels = out_w * out_h;
        let tile_pixels = tile_out_w * tile_out_h;
        let mut acc = vec![0.0f32; 3 * out_pixels];
        let mut weights = vec![0.0f32; out_pixels];
        let mut fx = vec![0.0f32; tile_out_w.max(1)];
        for (b, &(tx, ty)) in tiles_xy.iter().enumerate() {
            let (acc_r, rest) = acc.split_at_mut(out_pixels);
            let (acc_g, acc_b) = rest.split_at_mut(out_pixels);
            let tile_rgb = &batch[b * 3 * tile_pixels..(b + 1) * 3 * tile_pixels];
            accumulate_tile(
                [acc_r, acc_g, acc_b],
                &mut weights,
                tile_rgb,
                &mut fx,
                tx as usize,
                ty as usize,
                tile_out_w,
                tile_out_h,
                out_w,
                feather,
            );
        }
        normalize_acc(&mut acc, &weights, out_pixels);
        acc
    }

    #[test]
    fn production_matches_scalar_exactly() {
        let tile_out_w = 8usize;
        let tile_out_h = 8usize;
        let out_w = 12usize;
        let out_h = 8usize;
        let tiles = [(0u32, 0u32), (4, 0)];
        let tile_pixels = tile_out_w * tile_out_h;
        let mut gen = lcg(1234);
        let batch: Vec<f32> = (0..2 * 3 * tile_pixels).map(|_| gen()).collect();
        let reference = scalar_compose(&batch, &tiles, tile_out_w, tile_out_h, out_w, out_h, 48);
        assert_eq!(
            production_compose(&batch, &tiles, tile_out_w, tile_out_h, out_w, out_h, 48),
            reference
        );
    }

    #[test]
    fn single_pixel_tile_packs() {
        let batch = vec![0.5f32, 0.25, 1.0];
        let reference = scalar_compose(&batch, &[(0, 0)], 1, 1, 1, 1, 48);
        assert_eq!(reference, vec![128, 64, 255, 255]);
    }

    #[test]
    fn ramp_value_matches_js_on_all_lengths() {
        for len in [1u32, 2, 3, 48, 256, 2048] {
            for i in 0..len {
                let js = (i.min(len - 1 - i) + 1).min(48) as f32;
                assert_eq!(ramp_value(i, len, 48), js, "i={i} len={len}");
            }
        }
    }

    #[test]
    fn ramp_value_degenerate_len_is_defined() {
        assert_eq!(ramp_value(0, 0, 48), 1.0);
    }

    #[test]
    fn compose_planar_matches_scalar_reference() {
        let tile_out_w = 8usize;
        let tile_out_h = 8usize;
        let out_w = 14usize;
        let out_h = 8usize;
        let tiles = [(0u32, 0u32), (4, 0)];
        let tile_pixels = tile_out_w * tile_out_h;
        let mut gen = lcg(1234);
        let batch: Vec<f32> = (0..2 * 3 * tile_pixels).map(|_| gen()).collect();
        let expected = scalar_compose_planar(&batch, &tiles, tile_out_w, tile_out_h, out_w, out_h, 48);
        assert_eq!(
            production_compose_planar(&batch, &tiles, tile_out_w, tile_out_h, out_w, out_h, 48),
            expected
        );
        let single = vec![0.5f32, 0.25, 1.0];
        assert_eq!(
            production_compose_planar(&single, &[(0, 0)], 1, 1, 1, 1, 48),
            scalar_compose_planar(&single, &[(0, 0)], 1, 1, 1, 1, 48)
        );
        assert_eq!(
            production_compose_planar(&single, &[(0, 0)], 1, 1, 1, 1, 48),
            vec![0.5f32, 0.25, 1.0]
        );
    }

    #[test]
    fn compose_planar_exec_matches_scalar_and_exposes_acc() {
        let batch: Vec<f32> = (0..24usize).map(|i| i as f32 / 10.0 - 0.5).collect();
        stage_ptr(0, (batch.len() * 4) as u32);
        stage_ptr(1, 16);
        assert_eq!(composer().batch_stage.len(), batch.len());
        assert_eq!(composer().tiles_stage.len(), 4);
        {
            let c = composer();
            c.batch_stage = batch.clone();
            c.tiles_stage = vec![0, 0, 1, 0];
        }
        compose_planar_exec(3, 2, 2, 2, 2, 2);
        let expected_planar = scalar_compose_planar(&batch, &[(0, 0), (1, 0)], 2, 2, 3, 2, 2);
        assert_eq!(composer().acc, expected_planar);
        assert_eq!(acc_output_len(), (expected_planar.len() * 4) as u32);
        assert_eq!(acc_output_ptr(), composer().acc.as_ptr() as u32);
        compose_exec(3, 2, 2, 2, 2, 2);
        assert_eq!(
            composer().rgba,
            scalar_compose(&batch, &[(0, 0), (1, 0)], 2, 2, 3, 2, 2)
        );
    }

    #[test]
    #[should_panic(expected = "exceeds the output cap")]
    fn checked_dims_reject_huge_frames_before_any_alloc() {
        checked_out_pixels(u32::MAX, u32::MAX);
    }

    #[test]
    #[should_panic(expected = "exceeds the output cap")]
    fn checked_dims_reject_huge_single_counts() {
        checked_out_pixels(u32::MAX, 1);
    }

    #[test]
    fn checked_dims_accept_real_frames() {
        assert_eq!(checked_out_pixels(16384, 16384), 16384 * 16384);
        assert_eq!(checked_out_pixels(640, 360), 640 * 360);
    }
}
