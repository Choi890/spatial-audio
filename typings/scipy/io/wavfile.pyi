from typing import IO, Any

import numpy as np
from numpy.typing import NDArray

def read(filename: str | IO[bytes], mmap: bool = ...) -> tuple[int, NDArray[Any]]: ...
def write(filename: str | IO[bytes], rate: int, data: NDArray[np.floating[Any]] | NDArray[np.integer[Any]]) -> None: ...
