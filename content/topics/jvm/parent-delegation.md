---
title: 什么是双亲委派模型
order: 5
difficulty: 中等
frequency: 高频
summary: 介绍类加载器分类，以及加载请求如何向上委派。
---

## 类加载器的分类

> 类加载器的分类：  
> BootStrap ClassLoader : 是虚拟机自身的一部分，用来加载JAVA_HOME/lib/目录中的，或者被-Xbootclasspath参数所指定的路径中并且被虚拟机识别的类库；  
> Extension ClassLoader : 负责加载/lib/ext目录或java.ext.dirs系统变量指定的路径中的所有类库；  
> Application ClassLoader : 负责加载用户类路径（classpath）上的指定类库，我们可以直接使用这个类加载器。一般情况，如果我们没有自定义类加载器，默认使用这个加载器  
> Custom ClassLoader : 自定义加载器

![类加载器](/img/classLoader.png)

## 委派过程

双亲委派模型：如果一个类加载器收到了类加载请求，它首先不会自己区加载这个类，而是把这个请求委派给父类加载器去完成，每一层的类加载器都是如此，这样所有的加载请求都会被传送到顶层的启动类加载器中，只有当父类无法完成加载请求（它的搜索范围中没有找到所需要的类）时，子加载器才会尝试去加载类。

```java
ClassLoader loader = ClassLoader.getSystemClassLoader();
while (loader != null) {
    System.out.println(loader);
    loader = loader.getParent();
}
```
