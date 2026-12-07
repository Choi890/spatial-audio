from typing import Literal

import numpy as np
from numpy.typing import ArrayLike, NDArray

def maximum_filter1d(
    input: ArrayLike,
    size: int,
    axis: int = ...,
    mode: Literal["reflect", "constant", "nearest", "mirror", "wrap"] = ...,
    origin: int = ...,
) -> NDArray[np.float64]: ...
