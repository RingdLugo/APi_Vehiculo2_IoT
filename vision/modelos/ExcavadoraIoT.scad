/*
  Excavadora IoT — modelo paramétrico inspirado en la referencia adjunta.
  Unidades: milímetros. Es una maqueta visual, no un diseño mecánico para fabricar.

  Pose editable: boom_angle, stick_angle y bucket_curl.
  Vista previa: F5. Render final: F6. Exportación: File > Export > Export as STL.
*/

// Ángulos medidos en el plano lateral X-Z, en grados.
boom_angle = 145;       // pluma: hacia arriba y hacia la izquierda
stick_angle = 105;      // brazo secundario respecto a la pluma
bucket_curl = 12;       // giro del cucharón
cab_rotation = 0;       // giro de la cabina sobre la torreta

show_hydraulic_hoses = true;
show_tread_pads = true;
show_side_grilles = true;

orange = [0.96, 0.43, 0.035];
orange_light = [1.00, 0.59, 0.09];
orange_dark = [0.72, 0.27, 0.025];
rubber = [0.105, 0.115, 0.13];
rubber_edge = [0.19, 0.20, 0.22];
steel = [0.36, 0.39, 0.42];
steel_light = [0.67, 0.70, 0.71];
glass = [0.15, 0.46, 0.58, 0.82];
glass_glint = [0.44, 0.76, 0.82, 0.7];

$fn = 36;

// Construye una pieza extruida cuyo perfil 2D XY pasa al plano lateral XZ.
module side_profile(points, width) {
    rotate([90,0,0]) linear_extrude(height=width, center=true) polygon(points=points);
}

module soft_box(size, radius=2) {
    minkowski() {
        cube([max(0.1,size[0]-2*radius), max(0.1,size[1]-2*radius), max(0.1,size[2]-2*radius)], center=true);
        sphere(r=radius);
    }
}

module link(a,b,r=3) {
    hull() { translate(a) sphere(r=r); translate(b) sphere(r=r); }
}

module flat_link(a,b,thickness=10,width=17) {
    hull() {
        translate(a) cube([thickness,width,thickness],center=true);
        translate(b) cube([thickness,width,thickness],center=true);
    }
}

module pivot(point,r=5,width=24) {
    translate(point) rotate([90,0,0]) {
        color(orange_dark) cylinder(h=width,r=r+1,center=true);
        color(steel) cylinder(h=width+1,r=r*.58,center=true);
        color([0.12,0.13,0.14]) cylinder(h=width+1.5,r=r*.24,center=true);
    }
}

module axial_cylinder(a,b,r=3.5) {
    delta=[b[0]-a[0],b[1]-a[1],b[2]-a[2]];
    length=sqrt(delta[0]*delta[0]+delta[1]*delta[1]+delta[2]*delta[2]);
    angle_y=atan2(delta[0],delta[2]);
    angle_x=-asin(delta[1]/length);
    translate([(a[0]+b[0])/2,(a[1]+b[1])/2,(a[2]+b[2])/2])
        rotate([angle_x,angle_y,0]) cylinder(h=length,r=r,center=true);
}

module hydraulic_cylinder(a,b,body_r=4.2,rod_r=2) {
    mid=[a[0]*.42+b[0]*.58,a[1]*.42+b[1]*.58,a[2]*.42+b[2]*.58];
    color([0.16,0.18,0.20]) axial_cylinder(a,b,body_r);
    color(steel_light) axial_cylinder(mid,b,rod_r);
    pivot(a,body_r,15);
    pivot(b,body_r,15);
}

module cable_run(points,r=1.35) {
    for (i=[0:len(points)-2]) link(points[i],points[i+1],r);
    // Abrazaderas periódicas en la manguera.
    for (i=[0:2:len(points)-1])
        translate(points[i]) sphere(r=r*1.55);
}

module track_unit(side=1) {
    y=side*25;
    left_x=8;
    right_x=96;
    wheel_z=15;
    wheel_r=14;

    // Banda continua de goma con perfil de extremos redondos.
    color(rubber) hull() {
        translate([left_x,y,wheel_z]) rotate([90,0,0]) cylinder(h=11,r=wheel_r,center=true);
        translate([right_x,y,wheel_z]) rotate([90,0,0]) cylinder(h=11,r=wheel_r,center=true);
    }

    // Rueda motriz y tensora.
    for (x=[left_x,right_x]) {
        color(steel) translate([x,y,wheel_z]) rotate([90,0,0]) cylinder(h=12,r=10.5,center=true);
        color(rubber_edge) translate([x,y-side*6.4,wheel_z]) rotate([90,0,0]) cylinder(h=1.3,r=6.8,center=true);
        color(steel_light) translate([x,y-side*7.2,wheel_z]) rotate([90,0,0]) cylinder(h=1.1,r=2.6,center=true);
    }

    // Rodillos inferiores y superiores visibles dentro del tren.
    for (x=[25,40,55,70,83]) {
        color(steel) translate([x,y,12.5]) rotate([90,0,0]) cylinder(h=9,r=5.6,center=true);
        color(rubber_edge) translate([x,y-side*5,12.5]) rotate([90,0,0]) cylinder(h=1.1,r=2.7,center=true);
    }
    for (x=[33,64])
        color(steel) translate([x,y,23]) rotate([90,0,0]) cylinder(h=8,r=3.6,center=true);

    // Bastidor lateral y tornillos.
    color([0.24,0.26,0.28]) translate([52,y-side*6.2,15]) cube([70,2.2,12],center=true);
    for (x=[16:10:88])
        color(steel_light) translate([x,y-side*7.5,15]) rotate([90,0,0]) cylinder(h=1.3,r=.85,center=true);

    if (show_tread_pads) {
        // Tacos transversales a lo largo de las partes rectas de la banda.
        for (x=[2:6:101], z=[2,28]) {
            color(rubber_edge) translate([x,y,z]) cube([3.3,12,2],center=true);
            color([0.24,0.25,0.27]) translate([x,y-side*6.7,z]) cube([2.2,1,1.1],center=true);
        }
        // Tacos de extremo alrededor de las ruedas.
        for (x=[-5,107], a=[-65:22:65])
            color(rubber_edge)
                translate([x+wheel_r*cos(a),y,wheel_z+wheel_r*sin(a)])
                rotate([0,-a,0]) cube([3,12,2],center=true);
    }
}

module undercarriage() {
    track_unit(-1);
    track_unit(1);

    // Viga transversal, pivote central y base de giro.
    color([0.20,0.22,0.24]) translate([52,0,31]) soft_box([77,34,13],3);
    color(rubber) translate([52,0,39]) cylinder(h=6,r=24,center=true);
    color(steel) translate([52,0,43]) cylinder(h=4,r=21,center=true);
    color(orange_dark) translate([52,0,47]) cylinder(h=5,r=19,center=true);
    color(orange) translate([52,0,50]) cylinder(h=4,r=17,center=true);
}

module upper_body() {
    // Motor/contrapeso trasero, a la derecha de la cabina.
    color(orange) translate([84,0,63]) soft_box([61,39,31],4);
    color(orange_light) translate([83,0,79]) soft_box([53,37,4],1.5);
    color(steel_light) translate([84,0,81.5]) soft_box([44,32,2.4],.8);
    color([0.19,0.21,0.23]) translate([105,0,60]) soft_box([16,39,26],3);

    // Tapa lateral y líneas de paneles.
    for (side=[-1,1]) {
        color(orange_dark) translate([74,side*20.1,58]) cube([.9,.8,17],center=true);
        color(orange_light) translate([85,side*20.15,55]) cube([16,.7,1.2],center=true);
        color(orange_light) translate([96,side*20.15,55]) cube([10,.7,1.2],center=true);
        color([0.92,0.9,0.78]) translate([74,side*20.35,66]) cube([.8,.65,11],center=true);
    }
    color([0.12,0.13,0.14])
        translate([75,-20.6,64]) rotate([90,0,0])
        linear_extrude(height=.5) text("258",size=7,font="Arial:style=Bold",halign="center",valign="center");

    if (show_side_grilles) {
        for (side=[-1,1]) {
            // Rejilla negra del radiador.
            color([0.08,0.09,0.10]) translate([94,side*20.4,66]) soft_box([17,1.1,16],1.7);
            for (x=[87:2.2:101])
                color([0.33,0.35,0.36]) translate([x,side*21,66]) rotate([0,0,0]) cube([.75,1,13],center=true);
            for (z=[60:2.2:72])
                color([0.26,0.28,0.29]) translate([94,side*21,z]) cube([15,1,.65],center=true);
        }
    }

    // Tubo de escape y tapa de servicio.
    color(steel) translate([69,0,84]) cylinder(h=7,r=3.2);
    color(dark) translate([69,0,88]) cylinder(h=1.4,r=4.1);
    color(orange_light) translate([81,0,83.4]) soft_box([25,27,1.5],.8);
    color([0.15,0.17,0.18]) translate([82,-14.2,84.2]) cube([12,1.3,1],center=true);
}

module cab_glass(side) {
    // Ventanas amplias y anguladas, con pilares oscuros al estilo de la referencia.
    translate([0,side*17.7,0]) {
        color(glass) side_profile([[25,57],[43,56],[48,84],[38,92],[28,89]],.7);
        color([0.08,0.12,0.14]) side_profile([[26,58],[28,58],[31,89],[29,89]],1.1);
        color([0.08,0.12,0.14]) side_profile([[42,57],[44,57],[49,84],[47,85]],1.1);
        color(glass_glint) side_profile([[31,86],[37,88],[39,77],[34,77]],.8);
    }
}

module cab() {
    translate([52,0,50]) rotate([0,0,cab_rotation]) translate([-52,0,-50]) {
        // Cabina compacta, techo y faldón inferior.
        color(orange) side_profile([[23,49],[63,49],[61,61],[55,92],[32,94],[24,83]],35);
        for (side=[-1,1]) cab_glass(side);
        // Bastidor de la puerta y marcos negros.
        color(orange_dark) side_profile([[47,52],[58,52],[54,74],[49,74]],35.6);
        color([0.08,0.10,0.12]) side_profile([[49,57],[50,57],[48,74],[47,74]],36.2);
        color(orange_light) translate([45,-18.3,60]) cube([8,1.2,2],center=true);
        color(dark) translate([53,-18.6,62]) sphere(r=1.1);
        // Techo sobresaliente, faro y espejo.
        color(orange_light) translate([43,0,94]) soft_box([34,39,5],1.8);
        color([1,.76,.20]) translate([51,-12,98]) cube([7,5,2],center=true);
        color(dark) link([27,-18,80],[18,-25,78],1.5);
        color([0.10,0.12,0.13]) translate([18,-25,78]) soft_box([8,5,5],1.4);
        // Peldaños y pasamanos de acceso.
        for (z=[51,56,61]) color(steel) translate([28,-20,z]) cube([13,4,1.5],center=true);
        color(dark) link([25,-21,51],[25,-21,64],1.2);
        color(dark) link([25,-21,64],[31,-21,66],1.2);
    }
}

module boom_and_stick() {
    pivot0=[24,0,87];
    elbow=[pivot0[0]+69*cos(boom_angle),0,pivot0[2]+69*sin(boom_angle)];
    stick_length=86;
    tip=[elbow[0]+stick_length*cos(boom_angle+stick_angle),0,elbow[2]+stick_length*sin(boom_angle+stick_angle)];

    // Pluma ancha y estrechada visualmente con una cubierta frontal.
    color(orange_dark) flat_link(pivot0,elbow,17,19);
    color(orange) flat_link([pivot0[0],-7,pivot0[2]+2],[elbow[0],-7,elbow[2]+2],13,13);
    color(orange_light) flat_link([pivot0[0],-14,pivot0[2]+4],[elbow[0]+4,-14,elbow[2]+4],3.4,2.3);
    color([0.20,0.12,0.06])
        translate([pivot0[0]+(elbow[0]-pivot0[0])*.45,-14.6,pivot0[2]+(elbow[2]-pivot0[2])*.45+8])
        rotate([0,-boom_angle,0]) rotate([90,0,0])
        linear_extrude(height=.5) text("IOT",size=6,font="Arial:style=Bold",halign="center",valign="center");
    pivot(pivot0,8,29);
    pivot(elbow,6.5,25);

    // Brazo secundario y placas laterales.
    color(orange_dark) flat_link(elbow,tip,13,17);
    color(orange_light) flat_link([elbow[0],-6,elbow[2]-1],[tip[0],-6,tip[2]-1],8,11);
    color(orange) flat_link([elbow[0],-12,elbow[2]+3],[tip[0]+2,-12,tip[2]+3],2.8,2.4);
    pivot(tip,5.5,23);

    // Placas de refuerzo y pernos de las articulaciones.
    for (p=[pivot0,elbow,tip])
        color(orange_light) translate([p[0],-10,p[2]]) rotate([90,0,0]) cylinder(h=2,r=7,center=true);

    // Cilindros hidráulicos en ambas etapas.
    hydraulic_cylinder([pivot0[0]+5,-10,pivot0[2]+6],[elbow[0]+17,-10,elbow[2]-8],5.2,2.6);
    hydraulic_cylinder([elbow[0]+7,-9,elbow[2]+2],[tip[0]+17,-9,tip[2]+11],4.2,2.2);
    hydraulic_cylinder([tip[0]+8,8,tip[2]+1],[tip[0]+22,8,tip[2]-13],3.1,1.7);

    if (show_hydraulic_hoses) {
        // Mangueras negras flexibles sujetas sobre la pluma y el brazo.
        color([0.07,0.08,0.09]) cable_run([
            [pivot0[0]+2,-11,pivot0[2]+9],
            [pivot0[0]+1,-11,pivot0[2]+19],
            [pivot0[0]-13,-11,pivot0[2]+26],
            [elbow[0]+3,-11,elbow[2]+17],
            [elbow[0]+16,-11,elbow[2]+9],
            [elbow[0]+23,-11,elbow[2]+1]
        ],1.65);
        color([0.07,0.08,0.09]) cable_run([
            [elbow[0]+3,-10,elbow[2]+13],
            [elbow[0]-4,-10,elbow[2]+19],
            [tip[0]+8,-10,tip[2]+18],
            [tip[0]+19,-10,tip[2]+11]
        ],1.3);
    }

    // Cucharón de acero con laterales gruesos, labio y dientes.
    translate(tip) rotate([0,-bucket_curl,0]) {
        color([0.16,0.18,0.20]) side_profile([[17,9],[-4,8],[-18,-2],[-28,-22],[-20,-29],[4,-27],[20,-17]],25);
        color(steel) side_profile([[17,9],[15,5],[-8,4],[-21,-19],[-19,-24],[-13,-18],[-3,-1],[14,-2]],20);
        color([0.12,0.14,0.16]) flat_link([-26,-5,-19],[-3,-5,-27],5,27);
        pivot([0,0,0],4.5,30);
        for (i=[0:4]) {
            color(steel_light) translate([-23+i*5,-13,-24]) rotate([0,0,-18]) cube([7,5,4],center=true);
        }
    }
}

module excavator() {
    undercarriage();
    upper_body();
    cab();
    boom_and_stick();
}

// Orientación inicial: vista isométrica desde el frente y un costado.
$vpt=[25,0,60];
$vpr=[68,0,35];
$vpd=330;
excavator();
