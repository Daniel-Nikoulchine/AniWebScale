
struct Composer {
    acc: Vec<f32>,
    weights: Vec<f32>,
    rgba: Vec<u8>,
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
    c.out_w = out_w;
    c.out_h = out_h;
    let out_pixels = checked_out_pixels(out_w, out_h);
    c.acc.resize(3 * out_pixels, 0.0);
    c.acc.fill(0.0);
    c.weights.resize(out_pixels, 0.0);
    c.weights.fill(0.0);
    c.rgba.resize(4 * out_pixels, 0);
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
    for i in 0..out_pixels {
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
pub extern "C" fn compose_output_ptr() -> u32 {
    composer().rgba.as_ptr() as u32
}

#[no_mangle]
pub extern "C" fn compose_output_len() -> u32 {
    composer().rgba.len() as u32
}

#[no_mangle]
pub extern "C" fn compose_single_exec(pixels: u32) {
    let c = composer();
    let out_pixels = checked_out_pixels(pixels, 1);
    assert!(c.batch_stage.len() >= 3 * out_pixels);
    c.rgba.resize(4 * out_pixels, 0);
    let (r_plane, rest) = c.batch_stage.split_at(out_pixels);
    let (g_plane, b_plane) = rest.split_at(out_pixels);
    for (i, out) in c.rgba.chunks_exact_mut(4).enumerate() {
        out[0] = (r_plane[i].max(0.0).min(1.0) as f64 * 255.0 + 0.5) as u8;
        out[1] = (g_plane[i].max(0.0).min(1.0) as f64 * 255.0 + 0.5) as u8;
        out[2] = (b_plane[i].max(0.0).min(1.0) as f64 * 255.0 + 0.5) as u8;
        out[3] = 255;
    }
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
