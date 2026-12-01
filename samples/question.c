#include <stdio.h>

void function(int x, int y, int z){
    printf("%d", x + y*y + z*z*z);
}


int main(){
    int x=5, y=4, z=3;
    if(x<0 || y<0 || z<0) printf("error\n");
    else function(x, y, z);
    return 0;
}