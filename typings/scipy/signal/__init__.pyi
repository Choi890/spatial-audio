from typing import Any, Literal

import numpy as np
from numpy.typing import ArrayLike, NDArray

def butter(
    N: int,
    Wn: float | tuple[float, float],
    btype: Literal["lowpass", "highpass", "bandpass", "bandstop", "low", "high"] = ...,
    analog: bool = ...,
    *,
    output: Literal["sos"],
    fs: float | None = ...,
) -> NDArray[np.float64]: ...
def sosfilt(sos: ArrayLike, x: ArrayLike, axis: int = ...) -> NDArray[np.float64]: ...
def sosfiltfilt(sos: ArrayLike, x: ArrayLike, axis: int = ...) -> NDArray[np.float64]: ...
def fftconvolve(
    in1: ArrayLike, in2: ArrayLike, mode: Literal["full", "valid", "same"] = ..., axes: int | None = ...
) -> NDArray[Any]: ...
def resample_poly(x: ArrayLike, up: int, down: int, axis: int = ...) -> NDArray[np.float64]: ...
