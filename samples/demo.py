def join_values(prefix: str, values: list[str], separator: str = ",") -> str:
    """Join values with an optional prefix."""
    return separator.join([prefix, *values])


def describe(value: str) -> str:
    return f"value={value}"


join_values("row", ["a", "b"])
join_values("row", ["a"], ";")
join_values(prefix="row", values=["a"], separator=";")
