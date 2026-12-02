typedef int (*BinaryOp)(int, int);
typedef BinaryOp (*ShiftOp)(BinaryOp, int);

ShiftOp make_shift(BinaryOp base, int shift) {
    return 0;
}

int apply_shift(void) {
    ShiftOp shifted = make_shift(0, 1);
    return shifted(0, 1);
}
