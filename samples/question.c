#include <stdio.h>

#define FUNC_COUNT 4

typedef int (*Function_Pointer)(int,int);

typedef struct {
    Function_Pointer func;
    const char* name;
} FunctionEntry;

int add(int a, int b) {
    return a + b;
}
int multiply(int a, int b) {
    return a * b;
}
int subtract(int a, int b) {
    return a - b;
}
int divide(int a, int b) {
    if (b != 0) {
        return a / b;
    } else {
        printf("Error: Division by zero!\n");
        return 0; // Return 0 or handle the error as needed
    }
}

FunctionEntry functionTable[] = {
    {add, "add"},
    {multiply, "multiply"},
    {subtract, "subtract"},
    {divide, "divide"}
};

Function_Pointer Function_shift(int shift, Function_Pointer srcF) {
    int srcFIndex = -1;
    for(int i = 0; i < FUNC_COUNT; i++) {
        if (functionTable[i].func == srcF) {
            srcFIndex = i;
            break;
        }
    }
    if(srcFIndex == -1) {
        printf("Error: Function pointer not found in the table!\n");
        return NULL; // Return NULL or handle the error as needed
    }
    int randomIndex = (shift + srcFIndex) % FUNC_COUNT;
    return functionTable[randomIndex].func;
}

int main(){
    int a=10, b=5;
    for(int i=0; i<FUNC_COUNT; i++){
        int result = functionTable[i].func(a, b);
        printf("%s(%d, %d) = %d\n", functionTable[i].name, a, b, result);
    }
    int shift; // Example shift value
    if(scanf("%d", &shift) != 1) {
        printf("Error: Invalid input for shift value!\n");
        return 1; // Exit with error code
    }
    a+=shift;
    b+=shift;
    for(int i=0; i<FUNC_COUNT; i++){
        Function_Pointer shiftedFunc = Function_shift(shift, functionTable[i].func);
        if(shiftedFunc != NULL) {
            int result = shiftedFunc(a, b);
            printf("Shifted %s(%d, %d) = %d\n", functionTable[i].name, a, b, result);
        } else {
            printf("Error: Shifted function pointer is NULL!\n");
        }
    }
    return 0;
}